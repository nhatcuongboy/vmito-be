import { FeeType, Prisma, SportType } from '@prisma/client';
import { removeVietnameseTones } from '../../common/utils/string.utils';
import { VN_UTC_OFFSET } from '../../common/utils/vn-time.utils';
import { UserRecommendationContext } from '../../recommendations/recommendation.types';
import { SessionTimeRange } from './available-session-filter.util';

/** Query filters accepted by `GET /sessions/available`. */
export interface AvailableSessionsFilters {
  date?: string;
  level?: number;
  levels?: number[];
  timeRanges?: SessionTimeRange[];
  city?: string;
  district?: string;
  venueId?: string;
  sportType?: SportType[];
  minFee?: number;
  maxFee?: number;
  minCourts?: number;
  maxCourts?: number;
  feeType?: FeeType;
  hasSlots?: boolean;
  minAvailableSlots?: number;
  searchQuery?: string;
  lat?: number;
  lng?: number;
  sortByDistance?: boolean;
  page?: number;
  limit?: number;
  hostId?: string;
  clubId?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  sessionType?: 'all' | 'regular' | 'facebook';
  favoriteOnly?: boolean;
  includeEnded?: boolean;
  /** Only sessions starting within this many hours from now. */
  withinHours?: number;
}

/**
 * Builds the Prisma `where` for session discovery. Pure: everything that
 * needs the database (favorites, recommendation context) is resolved by the
 * caller and passed in.
 */
export function buildAvailableSessionsWhere(
  filters: AvailableSessionsFilters | undefined,
  ctx: {
    userId?: string;
    favoriteIds?: string[];
    recommendationContext: UserRecommendationContext | null;
  }
): Prisma.SessionWhereInput {
  const { userId, favoriteIds, recommendationContext } = ctx;
  const where: Prisma.SessionWhereInput =
    filters?.favoriteOnly || filters?.includeEnded
      ? {}
      : {
          status: 'PREPARING', // Only show sessions that haven't started
          OR: [
            // Sessions with scheduledEndTime — use it as the deadline
            { scheduledEndTime: { gt: new Date() } },
            // Sessions without scheduledEndTime — fall back to endTime
            {
              scheduledEndTime: null,
              endTime: { gt: new Date() },
            },
          ],
        };

  // Initialize AND array if not present to avoid overwriting
  const andConditions: Prisma.SessionWhereInput[] = [
    // Kèo nội bộ (internal sessions) are hidden from public discovery
    { isInternal: false },
  ];

  // Sessions whose host closed registration can't be joined, so discovery
  // skips them. Saved (favorite) sessions stay visible: the user chose them,
  // and the club page / host profile list a specific owner's sessions, where
  // a closed one should still show (the client badges it).
  if (!filters?.favoriteOnly && !filters?.clubId && !filters?.hostId) {
    andConditions.push({ registrationOpen: true });
  }

  if (favoriteIds) {
    andConditions.push({ id: { in: favoriteIds } });
  }

  // The app's feed suggests sessions the viewer can still plan for today
  // or tomorrow; further out they compete with the Discover list instead.
  if (filters?.withinHours) {
    const horizon = new Date(Date.now() + filters.withinHours * 3600_000);
    andConditions.push({
      OR: [
        { startTime: { lte: horizon } },
        { startTime: null, scheduledStartTime: { lte: horizon } },
      ],
    });
  }

  if (filters?.sportType?.length) {
    andConditions.push({ sportType: { in: filters.sportType } });
  }

  // Date filter. Session discovery is defined in Vietnam time and uses the
  // same start value as the clients: actual start, then scheduled fallback.
  if (filters?.date) {
    const startOfDay = new Date(`${filters.date}T00:00:00.000${VN_UTC_OFFSET}`);
    const endOfDay = new Date(`${filters.date}T23:59:59.999${VN_UTC_OFFSET}`);

    andConditions.push({
      OR: [
        { startTime: { gte: startOfDay, lte: endOfDay } },
        {
          startTime: null,
          scheduledStartTime: { gte: startOfDay, lte: endOfDay },
        },
      ],
    });
  }

  // Level filter
  const selectedLevels = filters?.levels?.length
    ? filters.levels
    : filters?.level
      ? [filters.level]
      : undefined;
  if (selectedLevels) {
    andConditions.push({
      OR: [
        { requiredLevels: { hasSome: selectedLevels } },
        { requiredLevels: { equals: [] } },
      ],
    });
  }

  // Area filters — support comma-separated values for multi-select
  if (filters?.city) {
    const cityList = filters.city
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    if (cityList.length === 1) {
      andConditions.push({
        OR: [
          {
            venue: {
              city: { contains: cityList[0], mode: 'insensitive' },
            },
          },
          {
            venue: {
              newCity: { contains: cityList[0], mode: 'insensitive' },
            },
          },
          {
            customLocationCity: {
              contains: cityList[0],
              mode: 'insensitive',
            },
          },
          {
            customLocationAddress: {
              contains: cityList[0],
              mode: 'insensitive',
            },
          },
          { location: { contains: cityList[0], mode: 'insensitive' } },
        ],
      });
    } else {
      andConditions.push({
        OR: cityList.map((c) => ({
          OR: [
            { venue: { city: { contains: c, mode: 'insensitive' } } },
            { venue: { newCity: { contains: c, mode: 'insensitive' } } },
            {
              customLocationCity: { contains: c, mode: 'insensitive' },
            },
            {
              customLocationAddress: { contains: c, mode: 'insensitive' },
            },
            { location: { contains: c, mode: 'insensitive' } },
          ],
        })),
      });
    }
  }

  if (filters?.district) {
    const districtList = filters.district
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean);
    if (districtList.length === 1) {
      andConditions.push({
        OR: [
          {
            venue: {
              district: {
                contains: districtList[0],
                mode: 'insensitive',
              },
            },
          },
          {
            customLocationDistrict: {
              contains: districtList[0],
              mode: 'insensitive',
            },
          },
          {
            customLocationAddress: {
              contains: districtList[0],
              mode: 'insensitive',
            },
          },
          {
            venue: {
              newDistrict: {
                contains: districtList[0],
                mode: 'insensitive',
              },
            },
          },
          {
            location: {
              contains: districtList[0],
              mode: 'insensitive',
            },
          },
        ],
      });
    } else {
      andConditions.push({
        OR: districtList.map((d) => ({
          OR: [
            { venue: { district: { contains: d, mode: 'insensitive' } } },
            { venue: { newDistrict: { contains: d, mode: 'insensitive' } } },
            {
              customLocationDistrict: { contains: d, mode: 'insensitive' },
            },
            {
              customLocationAddress: { contains: d, mode: 'insensitive' },
            },
            { location: { contains: d, mode: 'insensitive' } },
          ],
        })),
      });
    }
  }

  // Venue filter
  if (filters?.venueId) {
    andConditions.push({
      venueId: filters.venueId,
    });
  }

  // Host filter
  if (filters?.hostId) {
    andConditions.push({
      hostId: filters.hostId,
    });
  }

  // Club filter: sessions a host linked to one of their clubs, for the
  // club page's "Kèo sắp tới". Internal sessions stay hidden as above.
  if (filters?.clubId) {
    andConditions.push({
      clubId: filters.clubId,
    });
  }

  if (filters?.sessionType === 'regular') {
    andConditions.push({ isCrawled: false });
  } else if (filters?.sessionType === 'facebook') {
    andConditions.push({ isCrawled: true });
  }

  // Fee filter. Fixed sessions match either gender; split sessions use the
  // known per-player amount and are excluded from an explicit range until it
  // has been calculated.
  if (
    filters?.feeType !== undefined ||
    filters?.minFee !== undefined ||
    filters?.maxFee !== undefined
  ) {
    const amountFilter = {
      ...(filters.minFee !== undefined ? { gte: filters.minFee } : {}),
      ...(filters.maxFee !== undefined ? { lte: filters.maxFee } : {}),
    };
    const hasAmountRange = Object.keys(amountFilter).length > 0;
    const feeConditions: Prisma.SessionWhereInput[] = [];
    if (!filters.feeType || filters.feeType === FeeType.FIXED) {
      feeConditions.push({
        feeConfig: {
          feeType: FeeType.FIXED,
          ...(hasAmountRange
            ? { OR: [{ maleFee: amountFilter }, { femaleFee: amountFilter }] }
            : {}),
        },
      });
    }
    if (!filters.feeType || filters.feeType === FeeType.SPLIT_EVENLY) {
      feeConditions.push({
        feeConfig: {
          feeType: FeeType.SPLIT_EVENLY,
          ...(hasAmountRange ? { splitPerPlayer: amountFilter } : {}),
        },
      });
    }
    andConditions.push({ OR: feeConditions });
  }

  if (filters?.minCourts !== undefined || filters?.maxCourts !== undefined) {
    andConditions.push({
      numberOfCourts: {
        ...(filters.minCourts !== undefined ? { gte: filters.minCourts } : {}),
        ...(filters.maxCourts !== undefined ? { lte: filters.maxCourts } : {}),
      },
    });
  }

  if (recommendationContext) {
    // Never suggest what the viewer already joined, requested or hosts.
    // Crawled Facebook sessions never take players here but are still
    // worth showing; they are ranked behind joinable ones below.
    andConditions.push({
      hostId: { not: userId },
      OR: [{ allowNewPlayers: true }, { isCrawled: true }],
      registrationOpen: true,
      NOT: {
        players: {
          some: {
            userId,
            registrationStatus: { in: ['PENDING', 'APPROVED'] },
          },
        },
      },
    });
    // A one-sport player is not shown the other sport unless they ask.
    if (!filters?.sportType?.length && recommendationContext.soleSport) {
      andConditions.push({ sportType: recommendationContext.soleSport });
    }
  }

  if (andConditions.length > 0) {
    where.AND = andConditions;
  }

  // Search query - full text search across multiple fields
  if (filters?.searchQuery) {
    const searchTerm = removeVietnameseTones(filters.searchQuery).toLowerCase();
    const searchConditions: Prisma.SessionWhereInput = {
      OR: [
        { searchTerms: { contains: searchTerm, mode: 'insensitive' } },
        // Fallback to old search fields for safety or if data not yet migrated
        { name: { contains: searchTerm, mode: 'insensitive' } },
        { location: { contains: searchTerm, mode: 'insensitive' } },
        { host: { name: { contains: searchTerm, mode: 'insensitive' } } },
        {
          venue: {
            OR: [
              { name: { contains: searchTerm, mode: 'insensitive' } },
              { address: { contains: searchTerm, mode: 'insensitive' } },
              { district: { contains: searchTerm, mode: 'insensitive' } },
              { city: { contains: searchTerm, mode: 'insensitive' } },
            ],
          },
        },
      ],
    };

    if (where.AND) {
      (where.AND as Prisma.SessionWhereInput[]).push(searchConditions);
    } else {
      where.AND = [searchConditions];
    }
  }

  return where;
}
