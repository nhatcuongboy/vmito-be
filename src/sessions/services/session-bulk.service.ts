import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateSessionDto,
  SessionLocationType,
} from '../dto/create-session.dto';
import { CloneSessionDto } from '../dto/clone-session.dto';
import { CourtDirection, Prisma } from '@prisma/client';
import { VALID_LEVELS } from '../../common/constants/level.constants';
import { SPORT_SEARCH_TOKENS } from '../../common/utils/sport.utils';
import {
  generateSlug,
  removeVietnameseTones,
} from '../../common/utils/string.utils';
import { SessionInputService } from './session-input.service';
import {
  cloneSessionWithNewDate,
  calculateRecurringDates,
  formatDateOnly,
} from '../utils/recurring-sessions.util';

/** Cloning a session and creating recurring/bulk sessions. */
@Injectable()
export class SessionBulkService {
  private readonly logger = new Logger(SessionBulkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionInput: SessionInputService
  ) {}

  async cloneSession(sourceSessionId: string, cloneDto: CloneSessionDto) {
    const startTime = new Date(cloneDto.startTime);
    const endTime = new Date(cloneDto.endTime);

    if (startTime <= new Date()) {
      throw new BadRequestException('Start time must be in the future');
    }

    if (endTime <= startTime) {
      throw new BadRequestException('End time must be after start time');
    }

    const sourceSession = await this.prisma.session.findUnique({
      where: { id: sourceSessionId },
      include: {
        courts: { orderBy: { courtNumber: 'asc' } },
        feeConfig: true,
      },
    });

    if (!sourceSession) {
      throw new NotFoundException('Session not found');
    }

    if (sourceSession.isCrawled) {
      throw new ForbiddenException('Crawled sessions cannot be cloned');
    }

    if (
      !['PREPARING', 'FINISHED', 'CANCELLED'].includes(sourceSession.status)
    ) {
      throw new BadRequestException(
        `Cannot clone a session with status ${sourceSession.status}`
      );
    }

    const customLocationName =
      sourceSession.customLocationName || sourceSession.location;
    if (!sourceSession.venueId && !customLocationName) {
      throw new BadRequestException('Source session has no valid location');
    }

    const createSessionDto: CreateSessionDto = {
      name: cloneDto.name ?? sourceSession.name,
      sportType: sourceSession.sportType,
      description: sourceSession.description || undefined,
      notes: sourceSession.notes || undefined,
      hostName: sourceSession.hostName || undefined,
      hostPhone: sourceSession.hostPhone || undefined,
      clubId: sourceSession.clubId,
      numberOfCourts: sourceSession.numberOfCourts,
      sessionDuration: Math.round(
        (endTime.getTime() - startTime.getTime()) / 60000
      ),
      maxPlayersPerCourt: sourceSession.maxPlayersPerCourt,
      requirePlayerInfo: sourceSession.requirePlayerInfo,
      allowGuestJoin: sourceSession.allowGuestJoin,
      allowNewPlayers: sourceSession.allowNewPlayers,
      autoCheckIn: sourceSession.autoCheckIn,
      allowZaloContact: sourceSession.allowZaloContact,
      isInternal: cloneDto.isInternal ?? sourceSession.isInternal,
      accessCode: cloneDto.accessCode,
      requiredLevels: sourceSession.requiredLevels,
      courtColor: sourceSession.courtColor || undefined,
      coverPhoto: sourceSession.coverPhoto || undefined,
      coverPhotoPublicId: sourceSession.coverPhotoPublicId || undefined,
      images: sourceSession.images,
      imagePublicIds: sourceSession.imagePublicIds,
      shuttlecock: sourceSession.shuttlecock || undefined,
      referenceVideoUrl: sourceSession.referenceVideoUrl,
      defaultMatchType: sourceSession.defaultMatchType,
      startTime: cloneDto.startTime,
      endTime: cloneDto.endTime,
      courts: sourceSession.courts.map((court) => ({
        courtNumber: court.courtNumber,
        courtName: court.courtName || undefined,
        direction: court.direction,
      })),
      feeConfig: sourceSession.feeConfig
        ? {
            feeType: sourceSession.feeConfig.feeType,
            maleFee: sourceSession.feeConfig.maleFee ?? undefined,
            femaleFee: sourceSession.feeConfig.femaleFee ?? undefined,
            notes: sourceSession.feeConfig.notes || undefined,
          }
        : undefined,
    };

    if (sourceSession.venueId) {
      createSessionDto.locationType = SessionLocationType.VENUE;
      createSessionDto.venueId = sourceSession.venueId;
    } else {
      createSessionDto.locationType = SessionLocationType.CUSTOM;
      createSessionDto.customLocation = {
        name: customLocationName!,
        address: sourceSession.customLocationAddress || undefined,
        placeId: sourceSession.customLocationPlaceId || undefined,
        lat: sourceSession.customLocationLat ?? undefined,
        lng: sourceSession.customLocationLng ?? undefined,
        district: sourceSession.customLocationDistrict || undefined,
        city: sourceSession.customLocationCity || undefined,
      };
    }

    return this.prisma.$transaction((tx) =>
      this.createSessionInternal(createSessionDto, sourceSession.hostId, tx)
    );
  }

  /**
   * Bulk session creation - creates multiple sessions at once
   */
  async createBulkSessions(
    bulkDto: {
      mode: string;
      baseSession: CreateSessionDto;
      specificDates?: { dates: string[] };
      recurringWeekdays?: {
        weekdays: number[];
        numberOfWeeks: number;
        startDate?: string;
      };
    },
    hostId: string
  ) {
    const { mode, baseSession, specificDates, recurringWeekdays } = bulkDto;

    // Validate mode and configs
    if (mode === 'specific-dates' && !specificDates?.dates?.length) {
      throw new BadRequestException(
        'specificDates.dates is required for specific-dates mode'
      );
    }

    if (
      mode === 'recurring-weekdays' &&
      (!recurringWeekdays?.weekdays?.length ||
        !recurringWeekdays?.numberOfWeeks)
    ) {
      throw new BadRequestException(
        'recurringWeekdays.weekdays and numberOfWeeks are required for recurring-weekdays mode'
      );
    }

    // Use Prisma transaction for all-or-nothing semantics
    try {
      const sessions = await this.prisma.$transaction(async (tx) => {
        const createdSessions: Awaited<
          ReturnType<typeof this.createSessionInternal>
        >[] = [];

        if (mode === 'single') {
          // Single session creation
          const session = await this.createSessionInternal(
            baseSession,
            hostId,
            tx
          );
          createdSessions.push(session);
        } else if (mode === 'specific-dates' && specificDates) {
          // Create base session first
          const baseSessionCreated = await this.createSessionInternal(
            baseSession,
            hostId,
            tx
          );
          createdSessions.push(baseSessionCreated);

          // Clone to specific dates
          for (const dateStr of specificDates.dates) {
            const clonedSessionDto = cloneSessionWithNewDate(
              baseSession,
              new Date(dateStr)
            );
            const clonedSession = await this.createSessionInternal(
              clonedSessionDto,
              hostId,
              tx
            );
            createdSessions.push(clonedSession);
          }
        } else if (mode === 'recurring-weekdays' && recurringWeekdays) {
          // Create base session first
          const baseSessionCreated = await this.createSessionInternal(
            baseSession,
            hostId,
            tx
          );
          createdSessions.push(baseSessionCreated);

          // Calculate recurring dates
          const startDate = recurringWeekdays.startDate
            ? new Date(recurringWeekdays.startDate)
            : baseSession.startTime
              ? new Date(baseSession.startTime)
              : new Date();

          const recurringDates = calculateRecurringDates(
            startDate,
            recurringWeekdays.weekdays,
            recurringWeekdays.numberOfWeeks
          );

          // Filter out base session date to avoid duplicates
          const baseSessionDate = baseSession.startTime
            ? new Date(baseSession.startTime)
            : new Date();
          const baseDateStr = formatDateOnly(baseSessionDate);

          const uniqueDates = recurringDates.filter(
            (date) => formatDateOnly(date) !== baseDateStr
          );

          // Create sessions for each unique date
          for (const date of uniqueDates) {
            const clonedSessionDto = cloneSessionWithNewDate(baseSession, date);
            const clonedSession = await this.createSessionInternal(
              clonedSessionDto,
              hostId,
              tx
            );
            createdSessions.push(clonedSession);
          }
        }

        return createdSessions;
      });

      return {
        success: true,
        sessionsCreated: sessions.length,
        sessions,
        errors: [],
      };
    } catch (error) {
      this.logger.error('Bulk session creation failed:', error);
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      throw new BadRequestException(
        `Failed to create bulk sessions: ${errorMessage}`
      );
    }
  }

  /**
   * Internal method to create a single session within a transaction
   */
  private async createSessionInternal(
    createSessionDto: CreateSessionDto,
    hostId: string,
    tx?: Prisma.TransactionClient
  ) {
    const prismaClient = tx || this.prisma;

    const {
      name,
      numberOfCourts = 2,
      sessionDuration = 120,
      maxPlayersPerCourt = 8,
      requirePlayerInfo = true,
      allowGuestJoin = true,
      allowNewPlayers = true,
      registrationOpen = true,
      autoCheckIn = true,
      allowZaloContact = false,
      requiredLevels = [],
      startTime,
      endTime,
      description,
      hostName,
      hostPhone,
      clubId,
      courtColor,
      courts: courtsConfig,
      shuttlecock,
      coverPhoto,
      coverPhotoPublicId,
      images,
      imagePublicIds,
      referenceVideoUrl,
      defaultMatchType,
    } = createSessionDto;

    // Validate requiredLevels
    if (requiredLevels !== undefined && !Array.isArray(requiredLevels)) {
      throw new BadRequestException('requiredLevels must be an array');
    }

    const validLevels = VALID_LEVELS;
    const invalidLevels = requiredLevels?.filter(
      (level) => !validLevels.includes(level)
    );

    if (invalidLevels && invalidLevels.length > 0) {
      throw new BadRequestException(
        `Invalid level values: ${invalidLevels.join(', ')}. Valid levels are: ${validLevels.join(', ')}`
      );
    }
    const normalizedReferenceVideoUrl =
      this.sessionInput.normalizeReferenceVideoUrl(referenceVideoUrl);

    // Determine actual number of courts
    const finalNumberOfCourts =
      courtsConfig && Array.isArray(courtsConfig) && courtsConfig.length > 0
        ? courtsConfig.length
        : numberOfCourts;

    // Check if host exists
    const host = await prismaClient.user.findUnique({
      where: { id: hostId },
    });

    if (!host) {
      throw new NotFoundException('Host not found');
    }

    const resolvedLocation = await this.sessionInput.resolveSessionLocation(
      createSessionDto,
      prismaClient
    );
    const venueId = resolvedLocation.venueId;
    const finalLocation = resolvedLocation.location;

    const sportType = await this.sessionInput.resolveSessionSportType(
      venueId,
      createSessionDto.sportType,
      prismaClient
    );

    const isInternal = Boolean(createSessionDto.isInternal);
    let accessCode: string | null = null;
    if (isInternal) {
      accessCode =
        createSessionDto.accessCode?.trim().toUpperCase() ||
        (await this.sessionInput.generateUniqueSessionAccessCode(prismaClient));
    }

    // Create session
    const internalSearchTerms = removeVietnameseTones(
      `${name} ${finalLocation || ''} ${hostName || ''} ${resolvedLocation.venueSearchText} ${SPORT_SEARCH_TOKENS[sportType]}`
    ).toLowerCase();
    const session = await prismaClient.session.create({
      data: {
        name,
        slug: `${generateSlug(name)}-${Math.random().toString(36).substring(2, 7)}`,
        hostId,
        sportType,
        numberOfCourts: finalNumberOfCourts,
        sessionDuration,
        maxPlayersPerCourt,
        requirePlayerInfo,
        allowGuestJoin,
        allowNewPlayers,
        registrationOpen,
        autoCheckIn,
        allowZaloContact,
        isInternal,
        accessCode,
        requiredLevels: requiredLevels || [],
        searchTerms: internalSearchTerms,
        scheduledStartTime: startTime ? new Date(startTime) : new Date(),
        scheduledEndTime: endTime
          ? new Date(endTime)
          : new Date(Date.now() + sessionDuration * 60 * 1000),
        gracePeriodEnd: endTime
          ? new Date(new Date(endTime).getTime() + 30 * 60 * 1000)
          : new Date(Date.now() + (sessionDuration + 30) * 60 * 1000),
        startTime: startTime ? new Date(startTime) : new Date(),
        endTime: endTime
          ? new Date(endTime)
          : new Date(Date.now() + sessionDuration * 60 * 1000),
        status: 'PREPARING',
        description,
        notes: createSessionDto.notes ?? null,
        location: finalLocation,
        customLocationName: resolvedLocation.customLocationName,
        customLocationAddress: resolvedLocation.customLocationAddress,
        customLocationPlaceId: resolvedLocation.customLocationPlaceId,
        customLocationLat: resolvedLocation.customLocationLat,
        customLocationLng: resolvedLocation.customLocationLng,
        customLocationDistrict: resolvedLocation.customLocationDistrict,
        customLocationCity: resolvedLocation.customLocationCity,
        hostName,
        hostPhone,
        clubId: clubId || null,
        venueId,
        courtColor: courtColor || '#179a3b',
        defaultMatchType: defaultMatchType || 'DOUBLES',
        shuttlecock,
        coverPhoto,
        coverPhotoPublicId,
        images: images || [],
        imagePublicIds: imagePublicIds || [],
        referenceVideoUrl: normalizedReferenceVideoUrl,
      },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
        venue: true,
        club: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
      },
    });

    // Create courts for the session
    const courts: Array<{
      sessionId: string;
      courtNumber: number;
      courtName: string | null;
      direction: CourtDirection;
      status: 'EMPTY';
    }> = [];

    if (courtsConfig && Array.isArray(courtsConfig)) {
      for (const courtConfig of courtsConfig) {
        courts.push({
          sessionId: session.id,
          courtNumber: courtConfig.courtNumber,
          courtName: courtConfig.courtName || null,
          direction: courtConfig.direction || CourtDirection.HORIZONTAL,
          status: 'EMPTY' as const,
        });
      }
    } else {
      for (let i = 1; i <= session.numberOfCourts; i++) {
        courts.push({
          sessionId: session.id,
          courtNumber: i,
          courtName: null,
          direction: CourtDirection.HORIZONTAL,
          status: 'EMPTY' as const,
        });
      }
    }

    await prismaClient.court.createMany({
      data: courts,
    });

    // Create fee configuration if provided
    if (createSessionDto.feeConfig) {
      await prismaClient.sessionFeeConfig.create({
        data: {
          sessionId: session.id,
          feeType: createSessionDto.feeConfig.feeType,
          maleFee: createSessionDto.feeConfig.maleFee ?? null,
          femaleFee: createSessionDto.feeConfig.femaleFee ?? null,
          notes: createSessionDto.feeConfig.notes ?? null,
        },
      });
    }

    // Return session with full details
    return prismaClient.session.findUnique({
      where: { id: session.id },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
        courts: {
          orderBy: { courtNumber: 'asc' },
        },
        venue: true,
        feeConfig: true,
        club: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
        _count: {
          select: {
            players: { where: { registrationStatus: 'APPROVED' as const } },
            courts: true,
          },
        },
      },
    });
  }
}
