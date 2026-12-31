import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ClassStatus,
  ClassTuitionPeriod,
  FavoriteType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityFeedService } from '../activities/activity-feed.service';
import { FavoritesService } from '../favorites/favorites.service';
import { SportAvailabilityService } from '../feature-flags/sport-availability.service';
import { VALID_LEVELS } from '../common/constants/level.constants';
import { distanceKm } from '../common/utils/geo.utils';
import {
  generateSlug,
  removeVietnameseTones,
} from '../common/utils/string.utils';
import { notEndedClassWhere } from './class-expiry.util';
import { BrowseClassesDto, ClassPeriodValue } from './dto/browse-classes.dto';
import { CreateClassDto } from './dto/create-class.dto';
import { UpdateClassDto } from './dto/update-class.dto';

const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

// Same buckets as the clubs browse filter; HH:mm strings compare
// lexicographically because they're zero-padded 24h.
const CLASS_PERIOD_WINDOWS: Record<
  ClassPeriodValue,
  { start: string; end: string }
> = {
  morning: { start: '05:00', end: '12:00' },
  afternoon: { start: '12:00', end: '18:00' },
  evening: { start: '18:00', end: '23:59' },
};

import { UserRecommendationContextService } from '../recommendations/user-recommendation-context.service';
import { UserRecommendationContext } from '../recommendations/recommendation.types';
import { sortByRecommendation } from '../recommendations/recommendation.utils';
import {
  ScorableClass,
  scoreClass,
} from '../recommendations/scorers/class.scorer';

/** Newest published classes considered by `sortBy=recommended`. */
const RECOMMENDATION_CANDIDATES = 300;

@Injectable()
export class ClassesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly favorites: FavoritesService,
    private readonly recommendationContext: UserRecommendationContextService,
    private readonly activityFeedService: ActivityFeedService,
    private readonly sportAvailability: SportAvailabilityService
  ) {}

  private readonly publicInclude = {
    host: { select: { id: true, name: true, image: true } },
    venue: {
      select: {
        id: true,
        name: true,
        address: true,
        lat: true,
        lng: true,
        district: true,
        city: true,
        newAddress: true,
        newDistrict: true,
        newCity: true,
      },
    },
    schedules: {
      where: { isActive: true },
      orderBy: [{ dayOfWeek: 'asc' as const }, { startTime: 'asc' as const }],
    },
  } satisfies Prisma.ClassInclude;

  private validateInput(dto: Partial<CreateClassDto>) {
    if (dto.schedules) {
      if (dto.schedules.length === 0)
        throw new BadRequestException(
          'At least one class schedule is required'
        );
      for (const schedule of dto.schedules) {
        if (
          !timePattern.test(schedule.startTime) ||
          !timePattern.test(schedule.endTime) ||
          schedule.startTime >= schedule.endTime
        ) {
          throw new BadRequestException(
            'Each schedule must have a valid start time before its end time'
          );
        }
      }
    }
    if (
      dto.startDate &&
      dto.endDate &&
      new Date(dto.startDate) > new Date(dto.endDate)
    ) {
      throw new BadRequestException('endDate must be on or after startDate');
    }
    if (dto.requiredLevels?.some((level) => !VALID_LEVELS.includes(level))) {
      throw new BadRequestException(
        `Invalid level values. Valid levels are: ${VALID_LEVELS.join(', ')}`
      );
    }
    if (
      dto.tuitionPeriod &&
      dto.tuitionPeriod !== ClassTuitionPeriod.CONTACT &&
      dto.tuitionAmount === undefined
    ) {
      throw new BadRequestException(
        'tuitionAmount is required unless tuitionPeriod is CONTACT'
      );
    }
    if (
      dto.tuitionPeriod === ClassTuitionPeriod.CONTACT &&
      dto.tuitionAmount !== undefined
    ) {
      throw new BadRequestException(
        'tuitionAmount must be omitted when tuitionPeriod is CONTACT'
      );
    }
    if (dto.venueId && dto.customLocation)
      throw new BadRequestException(
        'Choose a venue or custom location, not both'
      );
  }

  private async locationData(dto: Partial<CreateClassDto>) {
    if (dto.venueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: dto.venueId },
        select: { id: true, name: true, address: true },
      });
      if (!venue) throw new NotFoundException('Venue not found');
      return {
        locationText: `${venue.name} ${venue.address}`,
        values: {
          venueId: venue.id,
          customLocationName: null,
          customLocationAddress: null,
          customLocationPlaceId: null,
          customLocationLat: null,
          customLocationLng: null,
          customLocationDistrict: null,
          customLocationCity: null,
        },
      };
    }
    if (dto.customLocation) {
      // A custom location belongs only to this class. Persist its snapshot on
      // Class and never create a Venue row from free-form user input.
      const location = dto.customLocation;
      return {
        locationText: `${location.name} ${location.address ?? ''}`,
        values: {
          venueId: null,
          customLocationName: location.name.trim(),
          customLocationAddress: location.address?.trim() || null,
          customLocationPlaceId: location.placeId?.trim() || null,
          customLocationLat: location.lat ?? null,
          customLocationLng: location.lng ?? null,
          customLocationDistrict: location.district?.trim() || null,
          customLocationCity: location.city?.trim() || null,
        },
      };
    }
    return undefined;
  }

  private socialLinksData(
    dto: CreateClassDto['socialLinks']
  ): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput {
    // Prisma distinguishes a database JSON null from JavaScript null in write
    // inputs. Use its explicit sentinel when clearing this nullable JSON field.
    if (!dto) return Prisma.JsonNull;
    const links = Object.fromEntries(
      (Object.entries(dto) as Array<[string, string | undefined]>).flatMap(
        ([key, value]) => {
          const url = value?.trim();
          return url ? [[key, url]] : [];
        }
      )
    );
    return Object.keys(links).length
      ? (links as Prisma.InputJsonValue)
      : Prisma.JsonNull;
  }

  private async uniqueSlug(name: string) {
    const base = generateSlug(name) || 'lop-hoc';
    let slug = base;
    let sequence = 2;
    while (
      await this.prisma.class.findFirst({
        where: { slug },
        select: { id: true },
      })
    ) {
      slug = `${base}-${sequence++}`;
    }
    return slug;
  }

  private assertOwner(item: { hostId: string }, userId: string, role: string) {
    if (role !== 'ADMIN' && item.hostId !== userId)
      throw new ForbiddenException('You can only manage your own classes');
  }

  async create(dto: CreateClassDto, userId: string) {
    this.validateInput(dto);
    const [user, location] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { name: true },
      }),
      this.locationData(dto),
    ]);
    if (!user) throw new NotFoundException('User not found');
    if (!location)
      throw new BadRequestException('A venue or custom location is required');
    await this.sportAvailability.assertAvailable(dto.sportType);
    const slug = await this.uniqueSlug(dto.name);
    const searchTerms = removeVietnameseTones(
      `${dto.name} ${dto.description ?? ''} ${location.locationText} ${dto.contactName ?? user.name}`
    ).toLowerCase();
    const tuitionPeriod = dto.tuitionPeriod ?? ClassTuitionPeriod.CONTACT;
    if (
      tuitionPeriod === ClassTuitionPeriod.CONTACT &&
      dto.tuitionAmount !== undefined
    ) {
      throw new BadRequestException(
        'tuitionAmount must be omitted when tuitionPeriod is CONTACT'
      );
    }
    return this.prisma.class.create({
      data: {
        slug,
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        contactName: dto.contactName?.trim() || user.name,
        contactPhone: dto.contactPhone.trim(),
        zaloUrl: dto.zaloUrl?.trim() || null,
        socialLinks: this.socialLinksData(dto.socialLinks),
        hostId: userId,
        sportType: dto.sportType,
        requiredLevels: dto.requiredLevels ?? [],
        startDate: dto.startDate ? new Date(dto.startDate) : null,
        endDate: dto.endDate ? new Date(dto.endDate) : null,
        capacity: dto.capacity ?? null,
        tuitionPeriod,
        tuitionAmount:
          tuitionPeriod === ClassTuitionPeriod.CONTACT
            ? null
            : (dto.tuitionAmount ?? null),
        tuitionNotes: dto.tuitionNotes?.trim() || null,
        ...location.values,
        searchTerms,
        coverPhoto: dto.coverPhoto?.trim() || null,
        coverPhotoPublicId: dto.coverPhotoPublicId?.trim() || null,
        images: dto.images ?? [],
        imagePublicIds: dto.imagePublicIds ?? [],
        schedules: {
          create: dto.schedules.map((schedule) => ({
            ...schedule,
            isActive: schedule.isActive ?? true,
          })),
        },
      },
      include: this.publicInclude,
    });
  }

  async browse(query: BrowseClassesDto, userId?: string) {
    const page = query.page ?? 1,
      limit = query.limit ?? 12,
      skip = (page - 1) * limit;
    const and: Prisma.ClassWhereInput[] = [
      { status: ClassStatus.PUBLISHED },
      notEndedClassWhere(),
    ];
    // "Gợi ý cho bạn": same filters, ranked per viewer. Anonymous viewers
    // fall back to newest first.
    const recommendationContext =
      query.sortBy === 'recommended' && userId
        ? await this.recommendationContext.build(userId, {
            lat: query.lat,
            lng: query.lng,
          })
        : null;
    if (recommendationContext) {
      // Never suggest the viewer's own class.
      and.push({ hostId: { not: userId } });
      if (!query.sportType && recommendationContext.soleSport) {
        and.push({ sportType: recommendationContext.soleSport });
      }
    }
    if (query.favoriteOnly) {
      const ids = userId
        ? await this.favorites.getFavoritedTargetIds(userId, FavoriteType.CLASS)
        : [];
      if (!ids.length)
        return { items: [], total: 0, page, limit, totalPages: 0 };
      and.push({ id: { in: ids } });
    }
    if (query.search) {
      const term = removeVietnameseTones(query.search).toLowerCase();
      and.push({
        OR: [
          { searchTerms: { contains: term, mode: 'insensitive' } },
          { name: { contains: query.search, mode: 'insensitive' } },
          { description: { contains: query.search, mode: 'insensitive' } },
        ],
      });
    }
    if (query.sportType) and.push({ sportType: query.sportType });
    if (query.level) {
      const levels = query.level
        .split(',')
        .map(Number)
        .filter(Number.isInteger);
      // An empty `requiredLevels` means "open to all levels", so it matches
      // any level filter (same rule as clubs).
      if (levels.length)
        and.push({
          OR: [
            { requiredLevels: { hasSome: levels } },
            { requiredLevels: { isEmpty: true } },
          ],
        });
    }
    if (query.city)
      and.push({
        OR: [
          { venue: { city: { contains: query.city, mode: 'insensitive' } } },
          { venue: { newCity: { contains: query.city, mode: 'insensitive' } } },
          { customLocationCity: { contains: query.city, mode: 'insensitive' } },
        ],
      });
    const districts = (query.district ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    if (districts.length)
      // The app sends the wards picked in its multi-select area filter.
      and.push({
        OR: districts.flatMap((district) => [
          { venue: { district: { contains: district, mode: 'insensitive' } } },
          {
            venue: { newDistrict: { contains: district, mode: 'insensitive' } },
          },
          {
            customLocationDistrict: { contains: district, mode: 'insensitive' },
          },
        ]),
      });
    const days = [
      ...(query.daysOfWeek ?? []),
      ...(query.dayOfWeek !== undefined ? [query.dayOfWeek] : []),
    ];
    if (days.length || query.periods?.length || query.timeFrom || query.timeTo)
      and.push({
        schedules: {
          some: {
            isActive: true,
            ...(days.length ? { dayOfWeek: { in: days } } : {}),
            ...(query.periods?.length
              ? {
                  // Overlap, like clubs: a 17:00–19:00 lesson is both
                  // afternoon and evening.
                  OR: query.periods.map((period) => ({
                    startTime: { lt: CLASS_PERIOD_WINDOWS[period].end },
                    endTime: { gt: CLASS_PERIOD_WINDOWS[period].start },
                  })),
                }
              : {}),
            ...(query.timeFrom ? { startTime: { gte: query.timeFrom } } : {}),
            ...(query.timeTo ? { endTime: { lte: query.timeTo } } : {}),
          },
        },
      });
    if (query.minTuition !== undefined || query.maxTuition !== undefined)
      and.push({
        tuitionAmount: {
          ...(query.minTuition !== undefined ? { gte: query.minTuition } : {}),
          ...(query.maxTuition !== undefined ? { lte: query.maxTuition } : {}),
        },
      });
    const where: Prisma.ClassWhereInput = { AND: and };
    const distanceSort =
      query.sortBy === 'distance' &&
      query.lat !== undefined &&
      query.lng !== undefined;
    const rankInMemory = distanceSort || !!recommendationContext;
    const [items, total] = await Promise.all([
      this.prisma.class.findMany({
        where,
        include: this.publicInclude,
        orderBy: { createdAt: 'desc' },
        ...(rankInMemory
          ? recommendationContext
            ? { take: RECOMMENDATION_CANDIDATES }
            : {}
          : { skip, take: limit }),
      }),
      this.prisma.class.count({ where }),
    ]);
    const withDistance = items.map((item) => ({
      ...item,
      distance: this.distance(
        query.lat,
        query.lng,
        item.venue?.lat ?? item.customLocationLat,
        item.venue?.lng ?? item.customLocationLng
      ),
    }));
    if (distanceSort)
      withDistance.sort(
        (a, b) =>
          (a.distance ?? Number.MAX_VALUE) - (b.distance ?? Number.MAX_VALUE) ||
          b.createdAt.getTime() - a.createdAt.getTime()
      );
    const result = recommendationContext
      ? this.rankForViewer(withDistance, recommendationContext).slice(
          skip,
          skip + limit
        )
      : distanceSort
        ? withDistance.slice(skip, skip + limit)
        : withDistance;
    // Recommendation ranks a capped candidate set; report that size so
    // pagination never promises pages it cannot serve.
    const reportedTotal = recommendationContext ? items.length : total;
    const favorites = userId
      ? await this.favorites.isFavoritedMap(
          userId,
          FavoriteType.CLASS,
          result.map((item) => item.id)
        )
      : new Set<string>();
    return {
      items: result.map((item) => ({
        ...item,
        isFavorite: favorites.has(item.id),
      })),
      total: reportedTotal,
      page,
      limit,
      totalPages: Math.ceil(reportedTotal / limit),
    };
  }

  /** See `recommendations/scorers/class.scorer`. */
  private rankForViewer<T extends ScorableClass>(
    items: T[],
    ctx: UserRecommendationContext
  ) {
    // "Typical price" is per tuition period: a monthly fee and a per-lesson
    // fee are not comparable.
    const amountsByPeriod = new Map<string, number[]>();
    for (const item of items) {
      if (item.tuitionAmount == null) continue;
      const list = amountsByPeriod.get(item.tuitionPeriod) ?? [];
      list.push(item.tuitionAmount);
      amountsByPeriod.set(item.tuitionPeriod, list);
    }
    const medians = new Map(
      [...amountsByPeriod].map(([period, amounts]) => {
        const sorted = [...amounts].sort((a, b) => a - b);
        return [period, sorted[Math.floor(sorted.length / 2)]];
      })
    );
    return sortByRecommendation(
      items.map((item) => ({
        ...item,
        recommendation: scoreClass(item, ctx, {
          medianTuition: medians.get(item.tuitionPeriod) ?? null,
        }),
      }))
    );
  }

  async mine(userId: string, role: string) {
    return this.prisma.class.findMany({
      where: role === 'ADMIN' ? {} : { hostId: userId },
      include: this.publicInclude,
      orderBy: { updatedAt: 'desc' },
    });
  }

  /** Minimal public payload consumed by the frontend-generated sitemap. */
  async sitemap() {
    return this.prisma.class.findMany({
      where: { status: { in: [ClassStatus.PUBLISHED, ClassStatus.CLOSED] } },
      select: { slug: true, updatedAt: true },
      orderBy: { updatedAt: 'desc' },
      take: 5000,
    });
  }

  async findOne(identifier: string, viewer?: { userId: string; role: string }) {
    const item = await this.prisma.class.findFirst({
      where: { OR: [{ id: identifier }, { slug: identifier }] },
      include: this.publicInclude,
    });
    if (!item) throw new NotFoundException('Class not found');
    const isOwner =
      viewer && (viewer.role === 'ADMIN' || viewer.userId === item.hostId);
    if (
      !isOwner &&
      item.status !== ClassStatus.PUBLISHED &&
      item.status !== ClassStatus.CLOSED
    )
      throw new NotFoundException('Class not found');
    const isFavorite = viewer
      ? (
          await this.favorites.isFavoritedMap(
            viewer.userId,
            FavoriteType.CLASS,
            [item.id]
          )
        ).has(item.id)
      : false;
    return { ...item, isFavorite };
  }

  async update(id: string, dto: UpdateClassDto, userId: string, role: string) {
    const current = await this.prisma.class.findUnique({
      where: { id },
      include: { venue: { select: { name: true, address: true } } },
    });
    if (!current) throw new NotFoundException('Class not found');
    this.assertOwner(current, userId, role);
    this.validateInput(dto);
    await this.sportAvailability.assertAvailable(
      dto.sportType,
      current.sportType
    );
    const location =
      dto.venueId !== undefined || dto.customLocation !== undefined
        ? await this.locationData(dto)
        : undefined;
    if (location === undefined && dto.venueId === null)
      throw new BadRequestException('A venue or custom location is required');
    const name = dto.name?.trim() ?? current.name;
    const searchLocation =
      location?.locationText ??
      (current.venue
        ? `${current.venue.name} ${current.venue.address}`
        : `${current.customLocationName ?? ''} ${current.customLocationAddress ?? ''}`);
    const searchTerms = removeVietnameseTones(
      `${name} ${dto.description ?? current.description ?? ''} ${searchLocation} ${dto.contactName ?? current.contactName}`
    ).toLowerCase();
    const effectiveTuitionPeriod = dto.tuitionPeriod ?? current.tuitionPeriod;
    const effectiveTuitionAmount =
      dto.tuitionAmount !== undefined
        ? dto.tuitionAmount
        : current.tuitionAmount;
    if (
      effectiveTuitionPeriod !== ClassTuitionPeriod.CONTACT &&
      effectiveTuitionAmount === null
    ) {
      throw new BadRequestException(
        'tuitionAmount is required unless tuitionPeriod is CONTACT'
      );
    }
    const updated = await this.prisma.class.update({
      where: { id },
      data: {
        // The slug never follows a rename: it is the link hosts have already
        // shared, and nothing redirects an old one.
        ...(dto.name !== undefined ? { name } : {}),
        ...(dto.sportType !== undefined ? { sportType: dto.sportType } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description?.trim() || null }
          : {}),
        ...(dto.contactName !== undefined
          ? { contactName: dto.contactName?.trim() || current.contactName }
          : {}),
        ...(dto.contactPhone !== undefined
          ? { contactPhone: dto.contactPhone.trim() }
          : {}),
        ...(dto.zaloUrl !== undefined
          ? { zaloUrl: dto.zaloUrl?.trim() || null }
          : {}),
        ...(dto.socialLinks !== undefined
          ? { socialLinks: this.socialLinksData(dto.socialLinks) }
          : {}),
        ...(dto.requiredLevels !== undefined
          ? { requiredLevels: dto.requiredLevels }
          : {}),
        ...(dto.startDate !== undefined
          ? { startDate: dto.startDate ? new Date(dto.startDate) : null }
          : {}),
        ...(dto.endDate !== undefined
          ? { endDate: dto.endDate ? new Date(dto.endDate) : null }
          : {}),
        ...(dto.capacity !== undefined ? { capacity: dto.capacity } : {}),
        ...(dto.tuitionPeriod !== undefined
          ? { tuitionPeriod: dto.tuitionPeriod }
          : {}),
        ...(effectiveTuitionPeriod === ClassTuitionPeriod.CONTACT
          ? { tuitionAmount: null }
          : dto.tuitionAmount !== undefined
            ? { tuitionAmount: dto.tuitionAmount }
            : {}),
        ...(dto.tuitionNotes !== undefined
          ? { tuitionNotes: dto.tuitionNotes?.trim() || null }
          : {}),
        ...(dto.coverPhoto !== undefined
          ? { coverPhoto: dto.coverPhoto || null }
          : {}),
        ...(dto.coverPhotoPublicId !== undefined
          ? { coverPhotoPublicId: dto.coverPhotoPublicId || null }
          : {}),
        ...(dto.images !== undefined ? { images: dto.images } : {}),
        ...(dto.imagePublicIds !== undefined
          ? { imagePublicIds: dto.imagePublicIds }
          : {}),
        ...(location ? location.values : {}),
        searchTerms,
        ...(dto.schedules
          ? {
              schedules: {
                deleteMany: {},
                create: dto.schedules.map((schedule) => ({
                  ...schedule,
                  isActive: schedule.isActive ?? true,
                })),
              },
            }
          : {}),
      },
      include: this.publicInclude,
    });
    await this.activityFeedService.postClassUpdated(updated, userId);
    return updated;
  }

  async updateStatus(
    id: string,
    status: ClassStatus,
    userId: string,
    role: string
  ) {
    const item = await this.prisma.class.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Class not found');
    this.assertOwner(item, userId, role);
    const updated = await this.prisma.class.update({
      where: { id },
      data: { status },
      include: this.publicInclude,
    });
    if (item.status !== ClassStatus.PUBLISHED) {
      await this.activityFeedService.postClassCreated(updated);
    }
    return updated;
  }

  async remove(id: string, userId: string, role: string) {
    const item = await this.prisma.class.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Class not found');
    this.assertOwner(item, userId, role);
    await this.prisma.class.delete({ where: { id } });
    return { message: 'Class deleted successfully' };
  }

  private distance(
    lat1?: number,
    lng1?: number,
    lat2?: number | null,
    lng2?: number | null
  ) {
    if (
      lat1 === undefined ||
      lng1 === undefined ||
      lat2 == null ||
      lng2 == null
    )
      return null;
    return distanceKm(lat1, lng1, lat2, lng2);
  }
}
