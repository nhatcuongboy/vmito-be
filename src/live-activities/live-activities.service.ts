import { Injectable, NotFoundException } from '@nestjs/common';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { PrismaService } from '../prisma/prisma.service';
import { RegisterLiveActivityDto } from './dto/register-live-activity.dto';
import {
  approvedPlayers,
  LIVE_ACTIVITY_FLAG,
} from './live-activity-refresh.service';
import { LiveActivitySchedulerService } from './live-activity-scheduler.service';
import {
  buildLiveActivityState,
  isFinalPhase,
  LIVE_ACTIVITY_PLAYER_SELECT,
  LIVE_ACTIVITY_SESSION_SELECT,
  LiveActivityState,
} from './live-activity-state';

/** The REST side: what the app reads, registers and drops. */
@Injectable()
export class LiveActivitiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly featureFlags: FeatureFlagsService,
    private readonly scheduler: LiveActivitySchedulerService
  ) {}

  async getState(
    sessionId: string,
    userId: string,
    deviceId?: string
  ): Promise<LiveActivityState> {
    const [isEnabled, session, players, device] = await Promise.all([
      this.featureFlags.isEnabled(LIVE_ACTIVITY_FLAG),
      this.prisma.session.findUnique({
        where: { id: sessionId },
        select: LIVE_ACTIVITY_SESSION_SELECT,
      }),
      this.prisma.player.findMany({
        where: approvedPlayers(sessionId, [userId]),
        select: LIVE_ACTIVITY_PLAYER_SELECT,
      }),
      this.prisma.notificationDevice.findFirst({
        where: { userId, ...(deviceId ? { deviceId } : {}) },
        orderBy: { lastSeenAt: 'desc' },
        select: { locale: true },
      }),
    ]);
    // One answer for every case: it must not reveal that a session exists.
    if (
      !isEnabled ||
      !session ||
      session.hostId === userId ||
      players.length === 0
    ) {
      throw new NotFoundException('No live activity for this session');
    }
    return buildLiveActivityState(session, players, device?.locale);
  }

  /** Registers or rotates the update token, and returns the current state. */
  async register(
    sessionId: string,
    userId: string,
    dto: RegisterLiveActivityDto
  ): Promise<LiveActivityState> {
    const { deviceId, pushToken } = dto;
    const state = await this.getState(sessionId, userId, deviceId);
    // Over already: the app ends it from the returned state.
    if (isFinalPhase(state.phase)) return state;

    const key = { sessionId_deviceId: { sessionId, deviceId } };
    const existing = await this.prisma.liveActivity.findUnique({ where: key });
    const isUnchanged =
      existing?.status === 'ACTIVE' &&
      existing.userId === userId &&
      existing.pushToken === pushToken;
    if (isUnchanged) return state;

    const fresh = {
      userId,
      pushToken,
      status: 'ACTIVE' as const,
      lastPhase: null,
      lastStateHash: null,
      lastSentAt: null,
      startedAt: new Date(),
      endedAt: null,
    };
    await this.prisma.liveActivity.upsert({
      where: key,
      create: { sessionId, deviceId, ...fresh },
      update: fresh,
    });
    // Covers a change that landed between reading the state and saving the
    // token, which nobody would otherwise push.
    this.scheduler.schedule(sessionId);
    return state;
  }

  /** The player swiped it away, or signed out. */
  async end(sessionId: string, userId: string, deviceId: string) {
    const { count } = await this.prisma.liveActivity.updateMany({
      where: { sessionId, deviceId, userId, status: { not: 'ENDED' } },
      data: { status: 'ENDED', endedAt: new Date() },
    });
    return { ended: count > 0 };
  }
}
