import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { LiveActivity, Prisma } from '@prisma/client';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  buildLiveActivityMessage,
  LiveActivityMessageInput,
} from './live-activity-message';
import {
  LiveActivityPushService,
  LiveActivitySendResult,
} from './live-activity-push.service';
import {
  buildLiveActivityState,
  isFinalPhase,
  LIVE_ACTIVITY_PLAYER_SELECT,
  LIVE_ACTIVITY_SESSION_SELECT,
} from './live-activity-state';

export const LIVE_ACTIVITY_FLAG = 'LIVE_ACTIVITY_ENABLED';

type PendingPush = LiveActivityMessageInput & {
  activity: LiveActivity;
  hash: string;
  isEnd: boolean;
};

/** Brings every activity of a session in line with the database. */
@Injectable()
export class LiveActivityRefreshService {
  private readonly logger = new Logger(LiveActivityRefreshService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly featureFlags: FeatureFlagsService,
    private readonly push: LiveActivityPushService
  ) {}

  /**
   * Sends the full state to each activity that does not show it yet. Safe to
   * repeat: an unchanged state is skipped and a failed one is tried again.
   */
  async refresh(sessionId: string): Promise<void> {
    if (!this.push.isConfigured) return;
    // Taken before reading, so an older state can never replace a newer one.
    const now = Math.floor(Date.now() / 1000);
    const activities = await this.prisma.liveActivity.findMany({
      where: { sessionId, status: 'ACTIVE', pushToken: { not: null } },
    });
    if (activities.length === 0) return;

    const pending = await this.pendingPushes(sessionId, activities, now);
    if (pending.length === 0) return;
    const results = await this.push.send(pending.map(buildLiveActivityMessage));
    await Promise.all(
      pending.map((push, index) => this.record(push, results[index]))
    );
    this.logger.log(
      JSON.stringify({
        event: 'live_activity_push',
        sessionId,
        phases: pending.map((push) => push.state.phase),
        results,
      })
    );
  }

  private async pendingPushes(
    sessionId: string,
    activities: LiveActivity[],
    now: number
  ): Promise<PendingPush[]> {
    const userIds = [...new Set(activities.map((a) => a.userId))];
    const [isEnabled, session, players, devices] = await Promise.all([
      this.featureFlags.isEnabled(LIVE_ACTIVITY_FLAG),
      this.prisma.session.findUnique({
        where: { id: sessionId },
        select: LIVE_ACTIVITY_SESSION_SELECT,
      }),
      this.prisma.player.findMany({
        where: approvedPlayers(sessionId, userIds),
        select: LIVE_ACTIVITY_PLAYER_SELECT,
      }),
      this.prisma.notificationDevice.findMany({
        where: {
          userId: { in: userIds },
          deviceId: { in: activities.map((a) => a.deviceId) },
        },
        select: { userId: true, deviceId: true, token: true, locale: true },
      }),
    ]);

    return activities.flatMap((activity) => {
      // Matching the user too: after an account switch on one phone, the first
      // account's session must not reach the second.
      const device = devices.find(
        (d) => d.deviceId === activity.deviceId && d.userId === activity.userId
      );
      if (!device || !activity.pushToken) return [];

      const state = buildLiveActivityState(
        session,
        players.filter((player) => player.userId === activity.userId),
        device.locale
      );
      const isEnd = !isEnabled || isFinalPhase(state.phase);
      const hash = hashOf(state);
      if (!isEnd && hash === activity.lastStateHash) return [];
      return [
        {
          activity,
          hash,
          isEnd,
          state,
          fcmToken: device.token,
          activityToken: activity.pushToken,
          previousPhase: activity.lastPhase,
          isRetired: !isEnabled,
          // Whole seconds only, and iOS drops a push that is not newer.
          timestamp: Math.max(now, epochSeconds(activity.lastSentAt) + 1),
        },
      ];
    });
  }

  private async record(push: PendingPush, result: LiveActivitySendResult) {
    // The cron retries while the hash still differs.
    if (result === 'RETRY') return;
    const isOver = push.isEnd || result === 'DEAD';
    await this.prisma.liveActivity.updateMany({
      // The app may have registered a new token while this was being sent.
      where: { id: push.activity.id, pushToken: push.activityToken },
      data: {
        lastPhase: push.state.phase,
        lastStateHash: push.hash,
        lastSentAt: new Date(push.timestamp * 1000),
        ...(isOver ? { status: 'ENDED', endedAt: new Date() } : {}),
      },
    });
  }
}

/** The approved slots of these accounts in one session. */
export function approvedPlayers(
  sessionId: string,
  userIds: string[]
): Prisma.PlayerWhereInput {
  return {
    sessionId,
    userId: { in: userIds },
    registrationStatus: 'APPROVED',
  };
}

function hashOf(state: object): string {
  return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

function epochSeconds(date: Date | null): number {
  return date ? Math.floor(date.getTime() / 1000) : 0;
}
