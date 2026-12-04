import { Injectable } from '@nestjs/common';
import { ViewTargetType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  Recommendation,
  UserRecommendationContext,
} from '../../recommendations/recommendation.types';
import { levelScore } from '../../recommendations/recommendation.utils';
import {
  ScorableVenue,
  scoreVenue,
} from '../../recommendations/scorers/venue.scorer';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Popularity signals and the per-viewer "recommended" venue ranking. */
@Injectable()
export class VenueRecommendationsService {
  constructor(private readonly prisma: PrismaService) {}

  /** 0..1 popularity per venue id: log-scaled views + sessions in 30 days. */
  async popularityScores(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const monthAgo = new Date(Date.now() - 30 * DAY_MS);
    const [views, recent] = await Promise.all([
      this.prisma.viewCount.findMany({
        where: { targetType: ViewTargetType.VENUE, targetId: { in: ids } },
        select: { targetId: true, count: true },
      }),
      this.prisma.session.groupBy({
        by: ['venueId'],
        where: {
          venueId: { in: ids },
          OR: [
            { startTime: { gte: monthAgo } },
            { startTime: null, scheduledStartTime: { gte: monthAgo } },
          ],
        },
        _count: { _all: true },
      }),
    ]);
    const viewCounts = new Map(views.map((v) => [v.targetId, v.count]));
    const recentCounts = new Map<string, number>();
    for (const row of recent) {
      if (row.venueId) recentCounts.set(row.venueId, row._count._all);
    }
    const maxViews = Math.max(0, ...viewCounts.values());
    const maxRecent = Math.max(0, ...recentCounts.values());
    return new Map(
      ids.map((id) => {
        const v =
          maxViews > 0
            ? Math.log1p(viewCounts.get(id) ?? 0) / Math.log1p(maxViews)
            : 0;
        const r = maxRecent > 0 ? (recentCounts.get(id) ?? 0) / maxRecent : 0;
        return [id, 0.5 * v + 0.5 * r];
      })
    );
  }

  /** Scores [venues]; see `recommendations/scorers/venue.scorer`. */
  async recommendVenues(
    venues: ScorableVenue[],
    ctx: UserRecommendationContext
  ): Promise<Map<string, Recommendation>> {
    const ids = venues.map((venue) => venue.id);
    const now = new Date();
    const weekAhead = new Date(now.getTime() + 7 * DAY_MS);
    const monthAgo = new Date(now.getTime() - 30 * DAY_MS);
    const [upcoming, views, recent] = await Promise.all([
      this.prisma.session.findMany({
        where: {
          venueId: { in: ids },
          status: 'PREPARING',
          isInternal: false,
          allowNewPlayers: true,
          registrationOpen: true,
          OR: [
            { startTime: { gte: now, lte: weekAhead } },
            {
              startTime: null,
              scheduledStartTime: { gte: now, lte: weekAhead },
            },
          ],
        },
        select: { venueId: true, requiredLevels: true },
      }),
      this.prisma.viewCount.findMany({
        where: { targetType: ViewTargetType.VENUE, targetId: { in: ids } },
        select: { targetId: true, count: true },
      }),
      this.prisma.session.groupBy({
        by: ['venueId'],
        where: {
          venueId: { in: ids },
          OR: [
            { startTime: { gte: monthAgo } },
            { startTime: null, scheduledStartTime: { gte: monthAgo } },
          ],
        },
        _count: { _all: true },
      }),
    ]);

    // Only sessions the viewer could join count as "có kèo hợp trình".
    const openSessions = new Map<string, number>();
    for (const session of upcoming) {
      if (!session.venueId || levelScore(ctx, session.requiredLevels) < 0.5) {
        continue;
      }
      openSessions.set(
        session.venueId,
        (openSessions.get(session.venueId) ?? 0) + 1
      );
    }
    const viewCounts = new Map(views.map((v) => [v.targetId, v.count]));
    const recentCounts = new Map<string, number>();
    for (const row of recent) {
      if (row.venueId) recentCounts.set(row.venueId, row._count._all);
    }
    const maxViews = Math.max(0, ...viewCounts.values());
    const maxRecent = Math.max(0, ...recentCounts.values());

    return new Map(
      venues.map((venue) => {
        // Views are heavy-tailed, so compare them on a log scale.
        const views =
          maxViews > 0
            ? Math.log1p(viewCounts.get(venue.id) ?? 0) / Math.log1p(maxViews)
            : 0;
        const sessions =
          maxRecent > 0 ? (recentCounts.get(venue.id) ?? 0) / maxRecent : 0;
        return [
          venue.id,
          scoreVenue(venue, ctx, {
            openSessions: openSessions.get(venue.id) ?? 0,
            popularity: 0.5 * views + 0.5 * sessions,
          }),
        ];
      })
    );
  }
}
