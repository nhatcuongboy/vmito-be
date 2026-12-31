import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  PUBLIC_HOST_SELECT,
  toPublicHost,
} from '../../common/utils/public-host.utils';
import { FavoriteType, Prisma, SessionStatus, SportType } from '@prisma/client';
import { removeVietnameseTones } from '../../common/utils/string.utils';
import { FavoritesService } from '../../favorites/favorites.service';
import {
  buildSessionOrderBy,
  sortSessionsByStatus,
} from '../utils/session-order.util';

/** Session lists for hosts, admins and public host profiles. */
@Injectable()
export class SessionListingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly favoritesService: FavoritesService
  ) {}

  async findAll(
    user?: { userId: string; role: string },
    filters?: {
      page?: number;
      limit?: number;
      hostId?: string;
      managedByUserId?: string;
      searchQuery?: string;
      sortBy?: string;
      sortOrder?: 'asc' | 'desc';
      status?: SessionStatus;
      excludeStatus?: SessionStatus;
      excludeStatuses?: SessionStatus[];
      endTimeBefore?: string;
      endTimeAfter?: string;
      startTimeFrom?: string;
      startTimeTo?: string;
      city?: string;
      district?: string;
      sportType?: SportType[];
      sessionType?: 'all' | 'regular' | 'facebook';
      favoriteOnly?: boolean;
    }
  ) {
    const page = filters?.page || 1;
    const limit = filters?.limit || 12;
    const skip = (page - 1) * limit;

    let favoriteIds: string[] | undefined;
    if (filters?.favoriteOnly) {
      favoriteIds = user?.userId
        ? await this.favoritesService.getFavoritedTargetIds(
            user.userId,
            FavoriteType.SESSION
          )
        : [];
      if (favoriteIds.length === 0) {
        return { data: [], total: 0, page, limit, totalPages: 0 };
      }
    }

    const where: Prisma.SessionWhereInput = {};

    // If hostId is provided in filters, use it (could add security check here)
    if (filters?.managedByUserId) {
      where.managers = { some: { userId: filters.managedByUserId } };
    } else if (filters?.hostId) {
      where.hostId = filters.hostId;
    } else if (user && user.role !== 'ADMIN') {
      // Default to filtering by current user if not admin
      where.hostId = user.userId;
    }

    if (favoriteIds) {
      where.id = { in: favoriteIds };
    }

    if (filters?.sportType?.length) {
      where.sportType = { in: filters.sportType };
    }

    if (filters?.searchQuery) {
      const searchTerm = removeVietnameseTones(
        filters.searchQuery
      ).toLowerCase();
      where.OR = [
        { searchTerms: { contains: searchTerm, mode: 'insensitive' } },
        { name: { contains: searchTerm, mode: 'insensitive' } },
        { location: { contains: searchTerm, mode: 'insensitive' } },
        { venue: { name: { contains: searchTerm, mode: 'insensitive' } } },
        { venue: { address: { contains: searchTerm, mode: 'insensitive' } } },
      ];
    }

    if (filters?.status) {
      where.status = filters.status;
    } else if (filters?.excludeStatuses && filters.excludeStatuses.length > 0) {
      where.status = { notIn: filters.excludeStatuses };
    } else if (filters?.excludeStatus) {
      where.status = { not: filters.excludeStatus };
    }

    if (filters?.endTimeBefore) {
      where.endTime = { lt: new Date(filters.endTimeBefore) };
    } else if (filters?.endTimeAfter) {
      where.endTime = { gte: new Date(filters.endTimeAfter) };
    }

    // Date range filter on when the session takes place. Prefer actual
    // startTime, fall back to scheduledStartTime for sessions not yet started.
    if (filters?.startTimeFrom || filters?.startTimeTo) {
      const range: Prisma.DateTimeNullableFilter = {};
      if (filters.startTimeFrom) range.gte = new Date(filters.startTimeFrom);
      if (filters.startTimeTo) range.lte = new Date(filters.startTimeTo);
      where.AND = [
        ...(Array.isArray(where.AND)
          ? where.AND
          : where.AND
            ? [where.AND]
            : []),
        {
          OR: [
            { startTime: range },
            { startTime: null, scheduledStartTime: range },
          ],
        },
      ];
    }

    if (filters?.city) {
      const venueWhere =
        (where.venue as Prisma.VenueWhereInput | undefined) ?? {};
      where.venue = {
        ...venueWhere,
        AND: [
          ...(Array.isArray(venueWhere.AND)
            ? venueWhere.AND
            : venueWhere.AND
              ? [venueWhere.AND]
              : []),
          {
            OR: [
              { city: { equals: filters.city, mode: 'insensitive' } },
              { newCity: { equals: filters.city, mode: 'insensitive' } },
            ],
          },
        ],
      };
    }

    if (filters?.district) {
      const venueWhere =
        (where.venue as Prisma.VenueWhereInput | undefined) ?? {};
      where.venue = {
        ...venueWhere,
        AND: [
          ...(Array.isArray(venueWhere.AND)
            ? venueWhere.AND
            : venueWhere.AND
              ? [venueWhere.AND]
              : []),
          {
            OR: [
              { district: { equals: filters.district, mode: 'insensitive' } },
              {
                newDistrict: { equals: filters.district, mode: 'insensitive' },
              },
            ],
          },
        ],
      };
    }

    if (filters?.sessionType === 'regular') {
      where.isCrawled = false;
    } else if (filters?.sessionType === 'facebook') {
      where.isCrawled = true;
    }

    // Non-host viewers (e.g. public host profile) cannot see internal sessions
    const isHostOrAdmin =
      user &&
      (filters?.hostId === user.userId ||
        filters?.managedByUserId === user.userId ||
        user.role === 'ADMIN');
    if (!isHostOrAdmin) {
      where.isInternal = false;
    }

    const total = await this.prisma.session.count({ where });
    const isStatusSort = filters?.sortBy === 'status';
    const orderBy = buildSessionOrderBy(filters?.sortBy, filters?.sortOrder);

    const data = await this.prisma.session.findMany({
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
      // For status sort, fetch all then sort + paginate in JS
      ...(isStatusSort ? {} : { skip, take: limit }),
    });

    const pageData = isStatusSort
      ? sortSessionsByStatus(data).slice(skip, skip + limit)
      : data;

    const favoriteSet = filters?.favoriteOnly
      ? new Set(pageData.map((s) => s.id))
      : user?.userId
        ? await this.favoritesService.isFavoritedMap(
            user.userId,
            FavoriteType.SESSION,
            pageData.map((s) => s.id)
          )
        : new Set<string>();

    return {
      data: pageData.map((s) => ({
        ...s,
        host: toPublicHost(s.host),
        isFavorite: favoriteSet.has(s.id),
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getPublicSessions(
    hostId: string,
    filters?: {
      page?: number;
      limit?: number;
      status?: SessionStatus;
      excludeStatus?: SessionStatus;
      excludeStatuses?: SessionStatus[];
      sortBy?: string;
      sortOrder?: 'asc' | 'desc';
      sessionType?: 'all' | 'regular' | 'facebook';
    }
  ) {
    return this.findAll(undefined, { ...filters, hostId });
  }
}
