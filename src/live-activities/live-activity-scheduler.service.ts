import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Subscription } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import {
  SessionEventType,
  SessionsGateway,
} from '../sessions/sessions.gateway';
import { LiveActivityRefreshService } from './live-activity-refresh.service';

/** Ending a match fires several events; they become one push. */
const COALESCE_MS = 500;
/** iOS removes an activity 12 hours after it started, whatever we do. */
const MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;
const KEEP_ENDED_MS = 7 * 24 * 60 * 60 * 1000;

/** A player is walking to a court, or was just told not to. */
const URGENT_EVENTS = new Set<SessionEventType | undefined>([
  SessionEventType.PLAYERS_SELECTED,
  SessionEventType.PLAYERS_DESELECTED,
]);

/** Decides when a session's activities are refreshed. */
@Injectable()
export class LiveActivitySchedulerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(LiveActivitySchedulerService.name);
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Tail of each session's queue, so two refreshes never overlap. */
  private readonly running = new Map<string, Promise<void>>();
  private subscription?: Subscription;

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: SessionsGateway,
    private readonly refresher: LiveActivityRefreshService
  ) {}

  onModuleInit() {
    this.subscription = this.gateway.sessionChanged$.subscribe((change) =>
      this.schedule(change.sessionId, URGENT_EVENTS.has(change.eventType))
    );
  }

  onModuleDestroy() {
    this.subscription?.unsubscribe();
    this.timers.forEach((timer) => clearTimeout(timer));
    this.timers.clear();
  }

  /** Returns at once: whoever changed the session never waits on FCM. */
  schedule(sessionId: string, isUrgent = false) {
    const waiting = this.timers.get(sessionId);
    if (waiting && !isUrgent) return;
    clearTimeout(waiting);
    this.timers.set(
      sessionId,
      setTimeout(
        () => {
          this.timers.delete(sessionId);
          void this.run(sessionId);
        },
        isUrgent ? 0 : COALESCE_MS
      )
    );
  }

  /**
   * Safety net: repairs what a deploy, a failed send or a change that emits no
   * event left behind, and ends activities once the feature is switched off.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async reconcile() {
    try {
      await this.prisma.liveActivity.updateMany({
        where: {
          status: { not: 'ENDED' },
          startedAt: { lt: new Date(Date.now() - MAX_LIFETIME_MS) },
        },
        data: { status: 'ENDED', endedAt: new Date() },
      });
      const sessions = await this.prisma.liveActivity.findMany({
        where: { status: 'ACTIVE' },
        distinct: ['sessionId'],
        select: { sessionId: true },
      });
      for (const { sessionId } of sessions) await this.run(sessionId);
    } catch (error) {
      this.logger.error('Live Activity reconcile failed', error);
    }
  }

  @Cron('45 3 * * *')
  async cleanup() {
    await this.prisma.liveActivity.deleteMany({
      where: {
        status: 'ENDED',
        endedAt: { lt: new Date(Date.now() - KEEP_ENDED_MS) },
      },
    });
  }

  private run(sessionId: string): Promise<void> {
    const previous = this.running.get(sessionId) ?? Promise.resolve();
    const current = previous
      .then(() => this.refresher.refresh(sessionId))
      .catch((error) =>
        this.logger.error(`Live Activity refresh failed: ${sessionId}`, error)
      )
      .finally(() => {
        if (this.running.get(sessionId) === current) {
          this.running.delete(sessionId);
        }
      });
    this.running.set(sessionId, current);
    return current;
  }
}
