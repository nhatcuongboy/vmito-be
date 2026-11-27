import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { BrowseTournamentsDto } from '../dto/browse-tournaments.dto';
import { VENUE_PUBLIC_OMIT } from '../../venues/venues.service';
import {
  TournamentStatus,
  TournamentPermission,
  FavoriteType,
  Prisma,
  TournamentRegistrationStatus,
} from '@prisma/client';
import { FavoritesService } from '../../favorites/favorites.service';
import { getVietnamTodayDate } from '../tournament-date';
import { UserRecommendationContextService } from '../../recommendations/user-recommendation-context.service';
import { sortByRecommendation } from '../../recommendations/recommendation.utils';
import {
  buildFriendPreviews,
  FriendPreview,
  idsWithFriends,
} from '../../recommendations/friend-preview.util';
import { scoreTournament } from '../../recommendations/scorers/tournament.scorer';

/** Tournament lists: public browsing (incl. recommended) and "my tournaments". */
@Injectable()
export class TournamentDiscoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly favoritesService: FavoritesService,
    private readonly recommendationContext: UserRecommendationContextService
  ) {}

  async findMyTournaments(userId: string) {
    // Tournaments the user hosts, has been assigned to manage, OR is an umpire/referee for.
    // The filtered `managers` relation lets the client read the caller's granted permissions
    // (empty for hosted tournaments, where the host has every permission).
    return this.prisma.tournament.findMany({
      where: {
        OR: [
          { hostId: userId },
          { managers: { some: { userId } } },
          { umpires: { some: { userId } } },
        ],
      },
      include: {
        managers: {
          where: { userId },
          select: { permissions: true },
        },
        venue: { omit: VENUE_PUBLIC_OMIT },
        tournamentVenues: {
          include: { venue: { omit: VENUE_PUBLIC_OMIT } },
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        },
        _count: {
          select: { categories: true, players: true, pairs: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * The requesting user's management access to a tournament: whether they are
   * the host or a system admin (both implicitly have every permission), and the
   * scopes granted to them as a manager. Used by the client to gate the manage UI.
   */
  async getMyAccess(idOrSlug: string, userId: string, role?: string) {
    const tournament = await this.prisma.tournament.findFirst({
      where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
      select: { id: true, hostId: true },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');

    const isHost = tournament.hostId === userId;
    const isAdmin = role === 'ADMIN';
    let permissions: TournamentPermission[] = [];
    if (!isHost && !isAdmin) {
      const manager = await this.prisma.tournamentManager.findUnique({
        where: {
          tournamentId_userId: { tournamentId: tournament.id, userId },
        },
        select: { permissions: true },
      });
      permissions = manager?.permissions ?? [];
    }

    return { tournamentId: tournament.id, isHost, isAdmin, permissions };
  }

  async findAll(query: BrowseTournamentsDto = {}, userId?: string) {
    if (
      query.dateFrom &&
      query.dateTo &&
      new Date(query.dateFrom) > new Date(query.dateTo)
    ) {
      throw new BadRequestException('Start date cannot be after end date');
    }

    let favoriteIds: string[] | undefined;
    if (query.favoriteOnly) {
      favoriteIds = userId
        ? await this.favoritesService.getFavoritedTargetIds(
            userId,
            FavoriteType.TOURNAMENT
          )
        : [];
      if (favoriteIds.length === 0) return [];
    }

    const andConditions: Prisma.TournamentWhereInput[] = [];
    if (query.publishedOnly) {
      // Cron is the durable state transition; this condition keeps public
      // discovery correct during deploy gaps or if a scheduler run fails.
      andConditions.push({
        OR: [
          { status: { not: TournamentStatus.PREPARING } },
          { endDate: { gte: getVietnamTodayDate() } },
        ],
      });
    }

    if (query.registrationOpenOnly) {
      // Mirrors the self-registration rule on `model Tournament`.
      andConditions.push(
        { isPublished: true },
        { status: TournamentStatus.PREPARING },
        { registrationOpen: true },
        {
          OR: [
            { registrationDeadline: null },
            { registrationDeadline: { gt: new Date() } },
          ],
        }
      );
    }

    const where: Prisma.TournamentWhereInput = {
      ...(favoriteIds ? { id: { in: favoriteIds } } : {}),
      ...(query.publishedOnly ? { isPublished: true } : {}),
      ...(query.keyword
        ? { name: { contains: query.keyword.trim(), mode: 'insensitive' } }
        : {}),
      ...(query.status?.length ? { status: { in: query.status } } : {}),
      ...(query.sportType?.length
        ? { sportType: { in: query.sportType } }
        : {}),
      ...(query.dateFrom || query.dateTo
        ? {
            startDate: query.dateTo
              ? { lte: new Date(`${query.dateTo}T23:59:59.999Z`) }
              : undefined,
            endDate: query.dateFrom
              ? { gte: new Date(`${query.dateFrom}T00:00:00.000Z`) }
              : undefined,
          }
        : {}),
    };

    const locationConditions: Prisma.TournamentWhereInput[] = [];
    const buildLocationCondition = (
      values: string[],
      legacyField: 'city' | 'district',
      currentField: 'newCity' | 'newDistrict'
    ): Prisma.TournamentWhereInput => ({
      OR: values.flatMap((value) => [
        {
          venue: {
            is: {
              OR: [
                { [legacyField]: { contains: value, mode: 'insensitive' } },
                { [currentField]: { contains: value, mode: 'insensitive' } },
              ],
            },
          },
        },
        {
          tournamentVenues: {
            some: {
              OR: [
                { [legacyField]: { contains: value, mode: 'insensitive' } },
                {
                  venue: {
                    is: {
                      OR: [
                        {
                          [legacyField]: {
                            contains: value,
                            mode: 'insensitive',
                          },
                        },
                        {
                          [currentField]: {
                            contains: value,
                            mode: 'insensitive',
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        },
      ]),
    });

    const cities = query.city
      ?.split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    if (cities?.length) {
      locationConditions.push(
        buildLocationCondition(cities, 'city', 'newCity')
      );
    }
    const districts = query.district
      ?.split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    if (districts?.length) {
      locationConditions.push(
        buildLocationCondition(districts, 'district', 'newDistrict')
      );
    }
    andConditions.push(...locationConditions);
    // "Gợi ý cho bạn": same filters, ranked per viewer. Anonymous viewers
    // fall back to the default order below.
    const recommendationContext =
      query.sortBy === 'recommended' && userId
        ? await this.recommendationContext.build(userId, {
            lat: query.lat,
            lng: query.lng,
          })
        : null;
    if (recommendationContext) {
      // Never suggest what the viewer organizes or already entered.
      andConditions.push(
        { hostId: { not: userId } },
        { players: { none: { userId } } },
        {
          registrationRequests: {
            none: {
              userId,
              status: {
                in: [
                  TournamentRegistrationStatus.PENDING,
                  TournamentRegistrationStatus.APPROVED,
                ],
              },
            },
          },
        }
      );
      if (!query.sportType?.length && recommendationContext.soleSport) {
        andConditions.push({ sportType: recommendationContext.soleSport });
      }
    }
    if (andConditions.length) where.AND = andConditions;

    const sortBy =
      !query.sortBy || query.sortBy === 'recommended'
        ? 'createdAt'
        : query.sortBy;
    const sortOrder = query.sortOrder ?? 'desc';

    const tournaments = await this.prisma.tournament.findMany({
      where,
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
        venue: { omit: VENUE_PUBLIC_OMIT },
        tournamentVenues: {
          include: { venue: { omit: VENUE_PUBLIC_OMIT } },
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        },
        // Names only — browse cards show the event chips ("ĐÔI NAM", "ĐÔI NAM
        // NỮ"). The full category payload belongs to findOne.
        categories: {
          select: { id: true, name: true, type: true },
          orderBy: { createdAt: 'asc' },
        },
        _count: {
          select: {
            players: true,
            pairs: true,
            categories: true,
          },
        },
      },
      orderBy: { [sortBy]: sortOrder },
    });

    const favoriteSet = query.favoriteOnly
      ? new Set(tournaments.map((t) => t.id))
      : userId
        ? await this.favoritesService.isFavoritedMap(
            userId,
            FavoriteType.TOURNAMENT,
            tournaments.map((t) => t.id)
          )
        : new Set<string>();

    const withFavorites = tournaments.map((t) => ({
      ...t,
      isFavorite: favoriteSet.has(t.id),
    }));
    const limit = query.limit;
    if (!recommendationContext) {
      return limit ? withFavorites.slice(0, limit) : withFavorites;
    }
    const friendCounts = await this.countFriendPlayers(
      tournaments.map((t) => t.id),
      recommendationContext.friendIds
    );
    const ranked = sortByRecommendation(
      withFavorites.map((t) => ({
        ...t,
        recommendation: scoreTournament(t, recommendationContext, {
          friendPlayers: friendCounts.get(t.id) ?? 0,
        }),
      }))
    );
    const served = limit ? ranked.slice(0, limit) : ranked;
    const friendPreviews = await this.loadFriendPreviews(
      served.map((t) => t.id),
      recommendationContext.friendIds,
      friendCounts
    );
    return served.map((t) => ({
      ...t,
      friendPreview: friendPreviews.get(t.id) ?? null,
    }));
  }

  /** See `recommendations/friend-preview.util`. One query per call. */
  private async loadFriendPreviews(
    tournamentIds: string[],
    friendIds: Set<string>,
    friendCounts: Map<string, number>
  ): Promise<Map<string, FriendPreview>> {
    const withFriends = idsWithFriends(tournamentIds, friendCounts);
    if (withFriends.length === 0) return new Map();
    const rows = await this.prisma.tournamentPlayer.findMany({
      where: {
        tournamentId: { in: withFriends },
        userId: { in: [...friendIds] },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        tournamentId: true,
        user: { select: { id: true, name: true, image: true } },
      },
    });
    return buildFriendPreviews(
      rows.map((row) => ({ itemId: row.tournamentId, user: row.user })),
      friendCounts
    );
  }

  /** Friends (see UserRecommendationContext) registered per tournament. */
  private async countFriendPlayers(
    tournamentIds: string[],
    friendIds: Set<string>
  ): Promise<Map<string, number>> {
    if (tournamentIds.length === 0 || friendIds.size === 0) return new Map();
    const rows = await this.prisma.tournamentPlayer.groupBy({
      by: ['tournamentId'],
      where: {
        tournamentId: { in: tournamentIds },
        userId: { in: [...friendIds] },
      },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.tournamentId, r._count._all]));
  }
}
