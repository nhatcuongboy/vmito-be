import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CourtDirection } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateSessionDto } from '../dto/create-session.dto';
import { VALID_LEVELS } from '../../common/constants/level.constants';
import { SPORT_SEARCH_TOKENS } from '../../common/utils/sport.utils';
import {
  generateSlug,
  removeVietnameseTones,
} from '../../common/utils/string.utils';
import { ActivityFeedService } from '../../activities/activity-feed.service';
import { FeatureFlagsService } from '../../feature-flags/feature-flags.service';
import { SessionInputService } from './session-input.service';

/** DB feature flag: auto-post a SESSION_CREATED activity on session create. */
export const NEWSFEED_SESSION_CREATED_FLAG = 'NEWSFEED_SESSION_CREATED_ENABLED';

/** Creates a single session with its courts and fee config. */
@Injectable()
export class SessionCreateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionInput: SessionInputService,
    private readonly featureFlags: FeatureFlagsService,
    private readonly activityFeedService: ActivityFeedService
  ) {}

  async create(createSessionDto: CreateSessionDto, hostId: string) {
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
    const host = await this.prisma.user.findUnique({
      where: { id: hostId },
    });

    if (!host) {
      throw new NotFoundException('Host not found');
    }

    const resolvedLocation =
      await this.sessionInput.resolveSessionLocation(createSessionDto);
    const venueId = resolvedLocation.venueId;
    const finalLocation = resolvedLocation.location;

    const sportType = await this.sessionInput.resolveSessionSportType(
      venueId,
      createSessionDto.sportType
    );

    // Calculate scheduled times
    const scheduledStart = startTime ? new Date(startTime) : new Date();
    const scheduledEnd = endTime
      ? new Date(endTime)
      : new Date(scheduledStart.getTime() + sessionDuration * 60 * 1000);
    // Grace period: 30 minutes after scheduled end
    const gracePeriodEnd = new Date(scheduledEnd.getTime() + 30 * 60 * 1000);

    const isInternal = Boolean(createSessionDto.isInternal);
    let accessCode: string | null = null;
    if (isInternal) {
      accessCode =
        createSessionDto.accessCode?.trim().toUpperCase() ||
        (await this.sessionInput.generateUniqueSessionAccessCode());
    }

    // Create session
    const sessionSlug = `${generateSlug(name)}-${Math.random().toString(36).substring(2, 7)}`;
    const sessionSearchTerms = removeVietnameseTones(
      `${name} ${finalLocation || ''} ${hostName || ''} ${resolvedLocation.venueSearchText} ${SPORT_SEARCH_TOKENS[sportType]}`
    ).toLowerCase();
    const session = await this.prisma.session.create({
      data: {
        name,
        slug: sessionSlug,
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
        searchTerms: sessionSearchTerms,

        // Scheduled times (planned)
        scheduledStartTime: scheduledStart,
        scheduledEndTime: scheduledEnd,
        gracePeriodEnd,

        // Keep startTime/endTime for backward compat (display purposes)
        startTime: scheduledStart,
        endTime: scheduledEnd,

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
      // Use provided courts configuration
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
      // Use default sequential courts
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

    await this.prisma.court.createMany({
      data: courts,
    });

    // Create fee configuration if provided
    if (createSessionDto.feeConfig) {
      await this.prisma.sessionFeeConfig.create({
        data: {
          sessionId: session.id,
          feeType: createSessionDto.feeConfig.feeType,
          maleFee: createSessionDto.feeConfig.maleFee ?? null,
          femaleFee: createSessionDto.feeConfig.femaleFee ?? null,
          notes: createSessionDto.feeConfig.notes ?? null,
        },
      });
    }

    if (await this.featureFlags.isEnabled(NEWSFEED_SESSION_CREATED_FLAG)) {
      await this.activityFeedService.postSessionCreated({
        id: session.id,
        slug: session.slug,
        name: session.name,
        hostId,
        coverPhoto: session.coverPhoto,
        scheduledStartTime: session.scheduledStartTime,
        location: session.location,
        isCrawled: session.isCrawled,
        isInternal: session.isInternal,
        sportType: session.sportType,
      });
    }

    // Return session with courts and feeConfig
    return this.prisma.session.findUnique({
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
        players: {
          orderBy: { playerNumber: 'asc' },
          select: {
            id: true,
            playerNumber: true,
            joinCode: true,
            qrCodeData: true,
            name: true,
            isJoined: true,

            isClubMember: true,
            clubId: true,
            club: {
              select: {
                id: true,
                name: true,
                color: true,
              },
            },
            isGuest: true,
            user: {
              select: {
                image: true,
              },
            },
          },
        },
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
