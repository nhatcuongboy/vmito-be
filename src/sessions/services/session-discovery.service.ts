import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  PUBLIC_HOST_SELECT,
  toPublicHost,
} from '../../common/utils/public-host.utils';
import { FavoriteType } from '@prisma/client';
import { FavoritesService } from '../../favorites/favorites.service';
import {
  filterAvailableSessions,
  paginateAvailableSessions,
} from '../utils/available-session-filter.util';
import {
  AvailableSessionsFilters,
  buildAvailableSessionsWhere,
} from '../utils/available-session-where.util';
import { buildSessionOrderBy } from '../utils/session-order.util';
import { UserRecommendationContextService } from '../../recommendations/user-recommendation-context.service';
import { Recommendation } from '../../recommendations/recommendation.types';
import { sortByRecommendation } from '../../recommendations/recommendation.utils';
import {
  buildFriendPreviews,
  FriendPreview,
  idsWithFriends,
} from '../../recommendations/friend-preview.util';
import {
  interleaveCrawledSessions,
  scoreSession,
} from '../../recommendations/scorers/session.scorer';
import { distanceKm } from '../../common/utils/geo.utils';

/** Upcoming sessions considered by `sortBy=recommended`. */
const RECOMMENDATION_CANDIDATES = 300;

/** The public Discover feed (`GET /sessions/available`), including distance and recommended ranking. */
@Injectable()
export class SessionDiscoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly favoritesService: FavoritesService,
    private readonly recommendationContext: UserRecommendationContextService
  ) {}

  async findAvailable(filters?: AvailableSessionsFilters, userId?: string) {
    const page = filters?.page || 1;
    const limit = filters?.limit || 12;
    const skip = (page - 1) * limit;

    // "Gợi ý cho bạn": same filters, ranked by a per-viewer score. Anonymous
    // viewers fall back to the default upcoming order.
    const isRecommended = filters?.sortBy === 'recommended' && !!userId;
    const recommendationContext = isRecommended
      ? await this.recommendationContext.build(userId, {
          lat: filters?.lat,
          lng: filters?.lng,
        })
      : null;

    let favoriteIds: string[] | undefined;
    if (filters?.favoriteOnly) {
      favoriteIds = userId
        ? await this.favoritesService.getFavoritedTargetIds(
            userId,
            FavoriteType.SESSION
          )
        : [];
      if (favoriteIds.length === 0) {
        return {
          data: [],
          pagination: { page, limit, total: 0, totalPages: 0 },
        };
      }
    }

    const where = buildAvailableSessionsWhere(filters, {
      userId,
      favoriteIds,
      recommendationContext,
    });

    const isDistanceSort =
      filters?.sortByDistance === true &&
      filters.lat !== undefined &&
      filters.lng !== undefined;
    const requiresPostFilter =
      isRecommended ||
      isDistanceSort ||
      Boolean(filters?.timeRanges?.length) ||
      filters?.hasSlots !== undefined ||
      filters?.minAvailableSlots !== undefined;

    // Build orderBy - use sortBy param if provided, otherwise default to startTime asc
    const orderBy =
      isDistanceSort || filters?.sortBy === 'recommended'
        ? { startTime: 'asc' as const } // distance sort is handled post-fetch
        : filters?.sortBy
          ? buildSessionOrderBy(filters.sortBy, filters.sortOrder)
          : { startTime: 'asc' as const };

    // Fetch sessions
    let sessions = await this.prisma.session.findMany({
      where,
      include: {
        host: { select: PUBLIC_HOST_SELECT },
        venue: true,
        feeConfig: true,
        _count: {
          select: {
            players: { where: { registrationStatus: 'APPROVED' as const } },
            courts: true,
          },
        },
        courts: {
          orderBy: { courtNumber: 'asc' },
        },
      },
      orderBy,
      // Distance is calculated in memory, so database pagination here would
      // limit ranking to an arbitrary time-sorted page.
      skip: requiresPostFilter ? undefined : skip,
      // Recommendation ranks the nearest upcoming candidates only; scoring
      // the whole future catalog would not change the first pages.
      take: requiresPostFilter
        ? isRecommended
          ? RECOMMENDATION_CANDIDATES
          : undefined
        : limit,
    });

    // Post-fetch filters (for complex calculations)

    sessions = filterAvailableSessions(sessions, {
      timeRanges: filters?.timeRanges,
      hasSlots: isRecommended ? true : filters?.hasSlots,
      minAvailableSlots: filters?.minAvailableSlots,
    });

    // Calculate distance and sort if geospatial params provided
    type SessionWithDistance = (typeof sessions)[number] & {
      distance?: number | null;
      recommendation?: Recommendation;
    };
    let sessionsToReturn: SessionWithDistance[] = sessions;
    let friendCounts: Map<string, number> | null = null;
    if (recommendationContext) {
      friendCounts = await this.countFriendsBySession(
        sessions.map((s) => s.id),
        recommendationContext.friendIds
      );
      sessionsToReturn = interleaveCrawledSessions(
        sortByRecommendation(
          sessions.map((session) => {
            const recommendation = scoreSession(
              session,
              recommendationContext,
              friendCounts!.get(session.id) ?? 0
            );
            // No reasons for crawled sessions: their score only orders them
            // among the other Facebook ones.
            return {
              ...session,
              recommendation: session.isCrawled
                ? { ...recommendation, reasons: [] }
                : recommendation,
            };
          })
        )
      );
    } else if (isDistanceSort) {
      // Calculate distance for each session using Haversine formula
      sessionsToReturn = sessions
        .map((session) => {
          const sessionLat = session.venue?.lat ?? session.customLocationLat;
          const sessionLng = session.venue?.lng ?? session.customLocationLng;
          if (sessionLat != null && sessionLng != null) {
            const distance = distanceKm(
              filters.lat!,
              filters.lng!,
              sessionLat,
              sessionLng
            );
            return { ...session, distance };
          }
          return { ...session, distance: null };
        })
        .sort((a, b) => {
          const startTimeDifference =
            ((a.startTime ?? a.scheduledStartTime)?.getTime() ??
              Number.MAX_SAFE_INTEGER) -
            ((b.startTime ?? b.scheduledStartTime)?.getTime() ??
              Number.MAX_SAFE_INTEGER);
          // Sort by distance (nulls last)
          if (a.distance === null && b.distance === null) {
            return startTimeDifference || a.id.localeCompare(b.id);
          }
          if (a.distance === null) return 1;
          if (b.distance === null) return -1;
          return (
            a.distance - b.distance ||
            startTimeDifference ||
            a.id.localeCompare(b.id)
          );
        });
    }

    const postFilteredPage = requiresPostFilter
      ? paginateAvailableSessions(sessionsToReturn, page, limit)
      : null;
    const total = postFilteredPage
      ? postFilteredPage.total
      : await this.prisma.session.count({ where });
    if (requiresPostFilter) {
      sessionsToReturn = postFilteredPage!.items;
    }

    const favoriteSet = filters?.favoriteOnly
      ? new Set(sessionsToReturn.map((s) => s.id))
      : userId
        ? await this.favoritesService.isFavoritedMap(
            userId,
            FavoriteType.SESSION,
            sessionsToReturn.map((s) => s.id)
          )
        : new Set<string>();

    const friendPreviews =
      recommendationContext && friendCounts
        ? await this.loadFriendPreviews(
            sessionsToReturn.map((s) => s.id),
            recommendationContext.friendIds,
            friendCounts
          )
        : null;

    return {
      data: sessionsToReturn.map((s) => ({
        ...s,
        host: toPublicHost(s.host),
        isFavorite: favoriteSet.has(s.id),
        ...(friendPreviews
          ? { friendPreview: friendPreviews.get(s.id) ?? null }
          : {}),
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /** See `recommendations/friend-preview.util`. One query per page. */
  private async loadFriendPreviews(
    sessionIds: string[],
    friendIds: Set<string>,
    friendCounts: Map<string, number>
  ): Promise<Map<string, FriendPreview>> {
    const withFriends = idsWithFriends(sessionIds, friendCounts);
    if (withFriends.length === 0) return new Map();
    const rows = await this.prisma.player.findMany({
      where: {
        sessionId: { in: withFriends },
        userId: { in: [...friendIds] },
        registrationStatus: 'APPROVED',
      },
      // `joinedAt` is null for players a host added directly.
      orderBy: { createdAt: 'desc' },
      select: {
        sessionId: true,
        user: { select: { id: true, name: true, image: true } },
      },
    });
    return buildFriendPreviews(
      rows.map((row) => ({ itemId: row.sessionId, user: row.user })),
      friendCounts
    );
  }

  /** Approved friends (see UserRecommendationContext) per session. */
  private async countFriendsBySession(
    sessionIds: string[],
    friendIds: Set<string>
  ): Promise<Map<string, number>> {
    if (sessionIds.length === 0 || friendIds.size === 0) return new Map();
    const rows = await this.prisma.player.groupBy({
      by: ['sessionId'],
      where: {
        sessionId: { in: sessionIds },
        userId: { in: [...friendIds] },
        registrationStatus: 'APPROVED',
      },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.sessionId, r._count._all]));
  }

  // Haversine formula to calculate distance between two lat/lng points in kilometers
}
