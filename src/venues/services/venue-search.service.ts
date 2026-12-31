import { Injectable } from '@nestjs/common';
import {
  ClosureStatus,
  FavoriteType,
  Prisma,
  SportType,
  VenueStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { FavoritesService } from '../../favorites/favorites.service';
import { SearchVenueDto } from '../dto/search-venue.dto';
import { removeVietnameseTones } from '../../common/utils/string.utils';
import { SPORT_PREFIX } from '../venue-search-terms.util';
import { VENUE_PUBLIC_OMIT } from '../venue-public-omit.constant';
import { Recommendation } from '../../recommendations/recommendation.types';
import { UserRecommendationContextService } from '../../recommendations/user-recommendation-context.service';
import { sortByRecommendation } from '../../recommendations/recommendation.utils';
import { distanceKm } from '../../common/utils/geo.utils';
import { VenueRecommendationsService } from './venue-recommendations.service';

/** What filtering by radius and every in-memory ordering need from a venue. */
const VENUE_RANKING_SELECT = {
  id: true,
  name: true,
  sportType: true,
  address: true,
  lat: true,
  lng: true,
  district: true,
  newDistrict: true,
  isVerified: true,
} satisfies Prisma.VenueSelect;

type VenueRankingFields = Prisma.VenueGetPayload<{
  select: typeof VENUE_RANKING_SELECT;
}>;

type RankedVenue = VenueRankingFields & {
  distance: number | null;
  recommendation?: Recommendation;
};

type PublicVenue = Prisma.VenueGetPayload<{ omit: typeof VENUE_PUBLIC_OMIT }>;

/** Public venue search (`GET /venues/search`): filters, relevance and distance ordering. */
@Injectable()
export class VenueSearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly favoritesService: FavoritesService,
    private readonly recommendationContext: UserRecommendationContextService,
    private readonly recommendations: VenueRecommendationsService
  ) {}

  async searchVenues(
    filters: SearchVenueDto,
    userId?: string,
    options: { includeAllStatuses?: boolean } = {}
  ) {
    // Admin listing: don't default to ACTIVE / OPERATING venues only.
    const applyStatusDefaults = !options.includeAllStatuses;
    const {
      placeId,
      keyword,
      city,
      district,
      lat,
      lng,
      radius,
      status,
      isVerified,
      hasNewAddress,
      closureStatus,
      rentalEnabled,
      favoriteOnly,
      sportType,
      minCourts,
      maxCourts,
      sortBy: rawSortBy,
      sortOrder = 'asc',
      page = 1,
      limit = 12,
    } = filters;

    let favoriteIds: string[] | undefined;
    if (favoriteOnly) {
      favoriteIds = userId
        ? await this.favoritesService.getFavoritedTargetIds(
            userId,
            FavoriteType.VENUE
          )
        : [];
      if (favoriteIds.length === 0) {
        return {
          data: [],
          pagination: { page, limit, total: 0, totalPages: 0 },
        };
      }
    }

    // Auto-set sortBy to 'relevance' if keyword is provided and sortBy is not explicitly set
    const sortBy = rawSortBy || (keyword ? 'relevance' : 'name');
    // "Gợi ý cho bạn": same filters, ranked per viewer. Anonymous viewers
    // get the name order (buildOrderBy's fallback).
    const isRecommended = sortBy === 'recommended' && !!userId;
    const recommendationContext = isRecommended
      ? await this.recommendationContext.build(userId, { lat, lng })
      : null;

    const skip = (page - 1) * limit;
    const andConditions: Prisma.VenueWhereInput[] = [];

    if (placeId) {
      andConditions.push({ placeId });
    }

    if (sportType?.length) {
      andConditions.push({ sportTypes: { hasSome: sportType } });
    } else if (recommendationContext?.soleSport) {
      // A one-sport player is not shown the other sport unless they ask.
      andConditions.push({
        sportTypes: { has: recommendationContext.soleSport },
      });
    }

    // Keyword search (name OR address)
    if (keyword) {
      const normalizedKeyword = removeVietnameseTones(keyword).toLowerCase();
      const tokens = normalizedKeyword.split(/\s+/).filter(Boolean);

      andConditions.push({
        OR: [
          {
            AND: tokens.map((token) => ({
              searchTerms: {
                contains: token,
                mode: 'insensitive',
              },
            })),
          },
          { name: { contains: keyword, mode: 'insensitive' } },
          { address: { contains: keyword, mode: 'insensitive' } },
          { newAddress: { contains: keyword, mode: 'insensitive' } },
        ],
      });
    }

    // Location filters — support comma-separated values for multi-select
    if (city) {
      const cityList = city
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
      if (cityList.length === 1) {
        andConditions.push({
          OR: [
            { city: { contains: cityList[0], mode: 'insensitive' } },
            { newCity: { contains: cityList[0], mode: 'insensitive' } },
          ],
        });
      } else {
        andConditions.push({
          OR: cityList.flatMap((c) => [
            { city: { contains: c, mode: 'insensitive' } },
            { newCity: { contains: c, mode: 'insensitive' } },
          ]),
        });
      }
    }
    if (district) {
      const districtList = district
        .split(',')
        .map((d) => d.trim())
        .filter(Boolean);
      if (districtList.length === 1) {
        const normalizedDistrict = this.normalizeAdminUnit(districtList[0]);
        andConditions.push({
          OR: [
            { district: { equals: districtList[0], mode: 'insensitive' } },
            {
              district: {
                equals: normalizedDistrict,
                mode: 'insensitive',
              },
            },
            { newDistrict: { equals: districtList[0], mode: 'insensitive' } },
          ],
        });
      } else {
        andConditions.push({
          OR: districtList.flatMap((d) => {
            const normalized = this.normalizeAdminUnit(d);
            return [
              { district: { equals: d, mode: 'insensitive' } },
              { district: { equals: normalized, mode: 'insensitive' } },
              { newDistrict: { equals: d, mode: 'insensitive' } },
            ];
          }),
        });
      }
    }

    // Status filter - default to ACTIVE unless doing an exact placeId lookup
    if (status || (!placeId && applyStatusDefaults)) {
      andConditions.push({ status: status ?? VenueStatus.ACTIVE });
    }

    // Closure status filter - default to OPERATING unless doing an exact placeId lookup
    if (closureStatus || (!placeId && applyStatusDefaults)) {
      andConditions.push({
        closureStatus: closureStatus ?? ClosureStatus.OPERATING,
      });
    }

    if (rentalEnabled) {
      andConditions.push({ rentalEnabled: true });
    }

    // Verified filter
    if (isVerified !== undefined) {
      andConditions.push({ isVerified });
    }

    // New-era address presence filter (Nghị quyết 60 migration)
    if (hasNewAddress !== undefined) {
      andConditions.push(
        hasNewAddress ? { newAddress: { not: null } } : { newAddress: null }
      );
    }

    if (favoriteIds) {
      andConditions.push({ id: { in: favoriteIds } });
    }

    if (minCourts !== undefined || maxCourts !== undefined) {
      andConditions.push({
        numberOfCourts: {
          ...(minCourts !== undefined ? { gte: minCourts } : {}),
          ...(maxCourts !== undefined ? { lte: maxCourts } : {}),
        },
      });
    }

    const where: Prisma.VenueWhereInput =
      andConditions.length > 0 ? { AND: andConditions } : {};

    const isRelevanceSort = sortBy === 'relevance' && !!keyword;
    const isDistanceSort =
      sortBy === 'distance' && lat !== undefined && lng !== undefined;
    // Neither Prisma nor the database schema has a calculated distance field.
    // Fetch the matching set before pagination so distance can be calculated
    // and ranked globally, rather than only within an already name-paginated
    // page of venues.
    const isPopularSort = sortBy === 'popular';
    const requiresInMemoryPagination =
      isRelevanceSort || isDistanceSort || isRecommended || isPopularSort;

    // Relevance and distance are ranked after fetching. They must not be
    // paginated in the database first, otherwise page 1 would only be
    // correctly ranked inside an arbitrary subset of venues. Those orderings
    // read every match, so they load the ranking columns only; the page itself
    // is loaded in full once it is known.
    let candidates: VenueRankingFields[];
    let pageVenues: PublicVenue[] | null = null;
    let total: number;
    if (requiresInMemoryPagination) {
      candidates = await this.prisma.venue.findMany({
        where,
        select: VENUE_RANKING_SELECT,
      });
      total = candidates.length;
    } else {
      [pageVenues, total] = await Promise.all([
        this.prisma.venue.findMany({
          where,
          skip,
          take: limit,
          orderBy: this.buildOrderBy(sortBy, sortOrder),
          omit: VENUE_PUBLIC_OMIT,
        }),
        this.prisma.venue.count({ where }),
      ]);
      candidates = pageVenues;
    }

    // Post-fetch: distance calculation and filtering
    let result: RankedVenue[] = candidates.map((venue) => ({
      ...venue,
      distance:
        lat !== undefined && lng !== undefined && venue.lat && venue.lng
          ? distanceKm(lat, lng, venue.lat, venue.lng)
          : null,
    }));

    // Filter by radius
    if (lat !== undefined && lng !== undefined && radius !== undefined) {
      result = result.filter(
        (v) => v.distance === null || v.distance <= radius
      );
    }

    // Sort by distance if requested
    if (isDistanceSort) {
      result.sort((a, b) => {
        if (a.distance === null && b.distance === null) {
          return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
        }
        if (a.distance === null) return 1;
        if (b.distance === null) return -1;
        const distanceDifference =
          sortOrder === 'asc'
            ? a.distance - b.distance
            : b.distance - a.distance;
        if (distanceDifference !== 0) return distanceDifference;
        return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
      });
    }

    // "Phổ biến nhất": same signals as the recommendation popularity term
    // (views + recent sessions), but not personalised, so anonymous viewers
    // get it too.
    if (isPopularSort) {
      const popularity = await this.recommendations.popularityScores(
        result.map((v) => v.id)
      );
      result.sort(
        (a, b) =>
          (popularity.get(b.id) ?? 0) - (popularity.get(a.id) ?? 0) ||
          a.name.localeCompare(b.name) ||
          a.id.localeCompare(b.id)
      );
    }

    const finalTotal = radius !== undefined ? result.length : total;

    if (isRelevanceSort) {
      const lowerKeyword = keyword.toLowerCase();
      const normalizedKeyword = removeVietnameseTones(keyword).toLowerCase();
      const keywordTokens = normalizedKeyword.split(/\s+/).filter(Boolean);

      // Score against both the bare name and the sport-prefixed name
      // ("sân cầu lông nhật cường"), so queries that include the prefix
      // still get the exact/starts-with bonuses.
      const scoreVenue = (venue: {
        name: string;
        sportType?: SportType | null;
        address: string | null;
      }) => {
        const name = venue.name.toLowerCase();
        const normalized = removeVietnameseTones(venue.name).toLowerCase();
        const address = (venue.address || '').toLowerCase();
        const prefix = SPORT_PREFIX[venue.sportType ?? SportType.BADMINTON];

        return Math.max(
          this.calculateRelevanceScore(
            name,
            normalized,
            address,
            lowerKeyword,
            normalizedKeyword,
            keywordTokens
          ),
          this.calculateRelevanceScore(
            `${prefix.label.toLowerCase()} ${name}`,
            `${prefix.search} ${normalized}`,
            address,
            lowerKeyword,
            normalizedKeyword,
            keywordTokens
          )
        );
      };

      result.sort((a, b) => {
        const aName = a.name.toLowerCase();
        const bName = b.name.toLowerCase();

        // Calculate relevance scores
        const aScore = scoreVenue(a);
        const bScore = scoreVenue(b);

        // Sort by score descending
        if (aScore !== bScore) return bScore - aScore;

        // If same score, prefer shorter names (more specific)
        if (aName.length !== bName.length) {
          return aName.length - bName.length;
        }

        // Fallback to alphabetical order
        return aName.localeCompare(bName);
      });
      // Apply pagination in JS
      result = result.slice(skip, skip + limit);
    } else if (isDistanceSort || isPopularSort) {
      // Distance and popularity are calculated in memory, so paginate only after the global
      // distance ordering above has been established.
      result = result.slice(skip, skip + limit);
    } else if (recommendationContext) {
      const scores = await this.recommendations.recommendVenues(
        result,
        recommendationContext
      );
      result = sortByRecommendation(
        result.map((venue) => ({
          ...venue,
          recommendation: scores.get(venue.id)!,
        }))
      ).slice(skip, skip + limit);
    }

    const venues =
      pageVenues ??
      (await this.prisma.venue.findMany({
        where: { id: { in: result.map((v) => v.id) } },
        omit: VENUE_PUBLIC_OMIT,
      }));
    const venuesById = new Map(venues.map((venue) => [venue.id, venue]));

    const favoriteSet = favoriteOnly
      ? new Set(result.map((v) => v.id))
      : userId
        ? await this.favoritesService.isFavoritedMap(
            userId,
            FavoriteType.VENUE,
            result.map((v) => v.id)
          )
        : new Set<string>();

    return {
      data: result.flatMap(({ id, distance, recommendation }) => {
        const venue = venuesById.get(id);
        // Deleted between ranking and loading the page.
        if (!venue) return [];
        return {
          ...venue,
          distance,
          ...(recommendation && { recommendation }),
          isFavorite: favoriteSet.has(id),
        };
      }),
      pagination: {
        page,
        limit,
        total: finalTotal,
        totalPages: Math.ceil(finalTotal / limit),
      },
    };
  }

  /** Strips administrative prefixes for search matching without changing stored values. */
  private normalizeAdminUnit(value: string): string {
    return value.replace(/^(Quận|Huyện|Thị xã|Thành phố)\s+/i, '').trim();
  }

  private buildOrderBy(
    sortBy: string,
    sortOrder: string
  ): Prisma.VenueOrderByWithRelationInput {
    if (sortBy === 'distance') {
      // Distance sort is handled post-fetch; use name as DB fallback
      return { name: sortOrder as Prisma.SortOrder };
    }
    const supportedFields = [
      'name',
      'createdAt',
      'numberOfCourts',
      'hourlyRateFixed',
    ];
    const field = supportedFields.includes(sortBy) ? sortBy : 'name';
    const order = sortOrder as Prisma.SortOrder;
    // Push null values to the end for nullable numeric fields
    const nullableFields = ['numberOfCourts', 'hourlyRateFixed'];
    if (nullableFields.includes(field)) {
      return { [field]: { sort: order, nulls: 'last' } };
    }
    return { [field]: order };
  }

  /**
   * Calculate relevance score for venue search results.
   * Higher score = more relevant.
   */
  private calculateRelevanceScore(
    name: string,
    normalizedName: string,
    address: string,
    keyword: string,
    normalizedKeyword: string,
    keywordTokens: string[]
  ): number {
    let score = 0;

    // 1. Exact match (highest priority) - 1000 points
    if (name === keyword || normalizedName === normalizedKeyword) {
      score += 1000;
      return score; // Return immediately for exact matches
    }

    // 2. Starts with keyword - 500 points
    if (
      name.startsWith(keyword) ||
      normalizedName.startsWith(normalizedKeyword)
    ) {
      score += 500;
    }

    // 3. Contains keyword as whole phrase - 300 points
    if (name.includes(keyword) || normalizedName.includes(normalizedKeyword)) {
      score += 300;
    }

    // 4. Token matching - up to 200 points
    const nameTokens = normalizedName.split(/\s+/).filter(Boolean);
    let tokenMatchCount = 0;
    let exactTokenMatches = 0;

    for (const keywordToken of keywordTokens) {
      for (const nameToken of nameTokens) {
        if (nameToken === keywordToken) {
          exactTokenMatches++;
          tokenMatchCount++;
        } else if (
          nameToken.includes(keywordToken) ||
          keywordToken.includes(nameToken)
        ) {
          tokenMatchCount++;
        }
      }
    }

    // Exact token matches worth more
    score += exactTokenMatches * 50;
    score += (tokenMatchCount - exactTokenMatches) * 20;

    // 5. Address matching - 100 points
    if (
      address.includes(keyword) ||
      removeVietnameseTones(address).toLowerCase().includes(normalizedKeyword)
    ) {
      score += 100;
    }

    // 6. Bonus for shorter names (more specific) - up to 50 points
    // Penalize very long names
    const lengthPenalty = Math.max(0, 50 - normalizedName.length);
    score += lengthPenalty;

    return score;
  }
}
