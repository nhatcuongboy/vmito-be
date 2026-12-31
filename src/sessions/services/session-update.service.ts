import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateSessionDto } from '../dto/update-session.dto';
import { VALID_LEVELS } from '../../common/constants/level.constants';
import {
  SPORT_SEARCH_TOKENS,
  normalizeSportType,
} from '../../common/utils/sport.utils';
import { removeVietnameseTones } from '../../common/utils/string.utils';
import { SessionAccessService } from '../../common/session-access/session-access.service';
import { SessionsGateway } from '../sessions.gateway';
import { SessionInputService } from './session-input.service';
import { SessionCourtSyncService } from './session-court-sync.service';
import { SessionChangeNotifierService } from './session-change-notifier.service';

/** Edits a single session: its fields, courts and fee config. */
@Injectable()
export class SessionUpdateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionAccess: SessionAccessService,
    private readonly sessionInput: SessionInputService,
    private readonly courtSync: SessionCourtSyncService,
    private readonly sessionsGateway: SessionsGateway,
    private readonly changeNotifier: SessionChangeNotifierService
  ) {}

  async update(
    id: string,
    updateSessionDto: UpdateSessionDto,
    userId: string,
    role?: string
  ) {
    const existingSession = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!existingSession) {
      throw new NotFoundException('Session not found');
    }

    if (existingSession.isCrawled) {
      throw new ForbiddenException(
        'Crawled (vãng lai) sessions are view-only and cannot be modified.'
      );
    }

    await this.sessionAccess.assertAccess(
      existingSession,
      userId,
      role,
      'SESSION',
      'session.update'
    );

    // Validate requiredLevels if provided
    if (updateSessionDto.requiredLevels !== undefined) {
      if (!Array.isArray(updateSessionDto.requiredLevels)) {
        throw new BadRequestException('requiredLevels must be an array');
      }

      const validLevels = VALID_LEVELS;
      const invalidLevels = updateSessionDto.requiredLevels.filter(
        (level) => !validLevels.includes(level)
      );

      if (invalidLevels.length > 0) {
        throw new BadRequestException(
          `Invalid level values: ${invalidLevels.join(', ')}. Valid levels are: ${validLevels.join(', ')}`
        );
      }
    }

    const hasExplicitLocationUpdate =
      updateSessionDto.locationType !== undefined ||
      updateSessionDto.venueId !== undefined ||
      updateSessionDto.customLocation !== undefined;
    const resolvedLocation = hasExplicitLocationUpdate
      ? await this.sessionInput.resolveSessionLocation(updateSessionDto)
      : undefined;

    const updatedSportType =
      updateSessionDto.sportType ??
      normalizeSportType(existingSession.sportType);
    const targetVenueId = hasExplicitLocationUpdate
      ? resolvedLocation?.venueId
      : existingSession.venueId;
    await this.sessionInput.resolveSessionSportType(
      targetVenueId,
      updatedSportType
    );

    // Recompute searchTerms if any searchable field is being updated
    const needsSearchTermsUpdate =
      updateSessionDto.name !== undefined ||
      updateSessionDto.location !== undefined ||
      updateSessionDto.hostName !== undefined ||
      updateSessionDto.venue !== undefined ||
      updateSessionDto.sportType !== undefined ||
      hasExplicitLocationUpdate;
    let updatedSearchTerms: string | undefined;
    if (needsSearchTermsUpdate) {
      const updatedName = updateSessionDto.name ?? existingSession.name;
      const updatedLocation =
        resolvedLocation?.location ??
        updateSessionDto.location ??
        existingSession.location;
      const updatedHostName =
        updateSessionDto.hostName ?? existingSession.hostName;
      let venueNameAddress = '';
      if (resolvedLocation) {
        venueNameAddress = resolvedLocation.venueSearchText;
      } else if (updateSessionDto.venue) {
        venueNameAddress = `${updateSessionDto.venue.name} ${updateSessionDto.venue.address}`;
      } else if (existingSession.venueId) {
        const v = await this.prisma.venue.findUnique({
          where: { id: existingSession.venueId },
          select: { name: true, address: true },
        });
        if (v) venueNameAddress = `${v.name} ${v.address}`;
      }
      updatedSearchTerms = removeVietnameseTones(
        `${updatedName} ${updatedLocation || ''} ${updatedHostName || ''} ${venueNameAddress} ${SPORT_SEARCH_TOKENS[updatedSportType]}`
      ).toLowerCase();
    }
    const normalizedReferenceVideoUrl =
      this.sessionInput.normalizeReferenceVideoUrl(
        updateSessionDto.referenceVideoUrl
      );

    let updatedIsInternal = existingSession.isInternal;
    let updatedAccessCode = existingSession.accessCode;
    if (updateSessionDto.isInternal !== undefined) {
      updatedIsInternal = updateSessionDto.isInternal;
      if (updatedIsInternal) {
        if (updateSessionDto.accessCode?.trim()) {
          updatedAccessCode = updateSessionDto.accessCode.trim().toUpperCase();
        } else if (!updatedAccessCode) {
          updatedAccessCode =
            await this.sessionInput.generateUniqueSessionAccessCode();
        }
      }
    } else if (updateSessionDto.accessCode?.trim()) {
      updatedAccessCode = updateSessionDto.accessCode.trim().toUpperCase();
    }

    const session = await this.prisma.session.update({
      where: { id },
      data: {
        name: updateSessionDto.name,
        sportType: updateSessionDto.sportType,
        numberOfCourts: updateSessionDto.numberOfCourts,
        sessionDuration: updateSessionDto.sessionDuration,
        maxPlayersPerCourt: updateSessionDto.maxPlayersPerCourt,
        requirePlayerInfo: updateSessionDto.requirePlayerInfo,
        allowGuestJoin: updateSessionDto.allowGuestJoin,
        allowNewPlayers: updateSessionDto.allowNewPlayers,
        registrationOpen: updateSessionDto.registrationOpen,
        // Frozen once started so players already on court never contradict the rule
        autoCheckIn:
          existingSession.status === 'PREPARING'
            ? updateSessionDto.autoCheckIn
            : undefined,
        allowZaloContact: updateSessionDto.allowZaloContact,
        isInternal: updatedIsInternal,
        accessCode: updatedAccessCode,
        requiredLevels:
          updateSessionDto.requiredLevels !== undefined
            ? updateSessionDto.requiredLevels
            : undefined,
        startTime: updateSessionDto.startTime
          ? new Date(updateSessionDto.startTime)
          : undefined,
        endTime: updateSessionDto.endTime
          ? new Date(updateSessionDto.endTime)
          : undefined,
        // The scheduler reads the scheduled pair (reminders, auto-start) and
        // gracePeriodEnd (auto-finalize). Before a session starts they mirror
        // startTime/endTime, so a rescheduled session must move them too.
        ...(existingSession.status === 'PREPARING' && updateSessionDto.startTime
          ? { scheduledStartTime: new Date(updateSessionDto.startTime) }
          : {}),
        ...(existingSession.status === 'PREPARING' && updateSessionDto.endTime
          ? {
              scheduledEndTime: new Date(updateSessionDto.endTime),
              gracePeriodEnd: new Date(
                new Date(updateSessionDto.endTime).getTime() + 30 * 60 * 1000
              ),
            }
          : {}),
        description: updateSessionDto.description,
        notes: updateSessionDto.notes,
        location: hasExplicitLocationUpdate
          ? resolvedLocation?.location
          : updateSessionDto.location,
        customLocationName: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationName
          : undefined,
        customLocationAddress: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationAddress
          : undefined,
        customLocationPlaceId: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationPlaceId
          : undefined,
        customLocationLat: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationLat
          : undefined,
        customLocationLng: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationLng
          : undefined,
        customLocationDistrict: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationDistrict
          : undefined,
        customLocationCity: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationCity
          : undefined,
        hostName: updateSessionDto.hostName,
        searchTerms: updatedSearchTerms,
        hostPhone: updateSessionDto.hostPhone,
        club:
          updateSessionDto.clubId !== undefined
            ? updateSessionDto.clubId
              ? { connect: { id: updateSessionDto.clubId } }
              : { disconnect: true }
            : undefined,
        courtColor: updateSessionDto.courtColor,
        defaultMatchType: updateSessionDto.defaultMatchType,
        shuttlecock: updateSessionDto.shuttlecock,
        coverPhoto: updateSessionDto.coverPhoto,
        coverPhotoPublicId: updateSessionDto.coverPhotoPublicId,
        images: updateSessionDto.images,
        imagePublicIds: updateSessionDto.imagePublicIds,
        referenceVideoUrl: normalizedReferenceVideoUrl,
        venue: hasExplicitLocationUpdate
          ? resolvedLocation?.venueId
            ? { connect: { id: resolvedLocation.venueId } }
            : { disconnect: true }
          : updateSessionDto.venue
            ? {
                connectOrCreate: {
                  where: { placeId: updateSessionDto.venue.placeId },
                  create: {
                    placeId: updateSessionDto.venue.placeId,
                    name: updateSessionDto.venue.name,
                    address: updateSessionDto.venue.address,
                    lat: updateSessionDto.venue.lat,
                    lng: updateSessionDto.venue.lng,
                    district: updateSessionDto.venue.district,
                    city: updateSessionDto.venue.city,
                  },
                },
              }
            : undefined,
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
        feeConfig: true,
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

    await this.courtSync.sync(id, updateSessionDto, existingSession);
    await this.syncFeeConfig(id, updateSessionDto);

    this.sessionsGateway.notifySessionUpdate(id);
    void this.changeNotifier.scheduleChanged(existingSession, session, userId);

    return session;
  }

  private async syncFeeConfig(id: string, updateSessionDto: UpdateSessionDto) {
    // Handle fee configuration updates
    if (updateSessionDto.feeConfig !== undefined) {
      const existingFeeConfig = await this.prisma.sessionFeeConfig.findUnique({
        where: { sessionId: id },
      });

      if (updateSessionDto.feeConfig === null) {
        // Delete fee config if explicitly set to null
        if (existingFeeConfig) {
          await this.prisma.sessionFeeConfig.delete({
            where: { sessionId: id },
          });
        }
      } else if (existingFeeConfig) {
        // Update existing fee config
        await this.prisma.sessionFeeConfig.update({
          where: { sessionId: id },
          data: {
            feeType: updateSessionDto.feeConfig.feeType,
            maleFee: updateSessionDto.feeConfig.maleFee ?? null,
            femaleFee: updateSessionDto.feeConfig.femaleFee ?? null,
            notes: updateSessionDto.feeConfig.notes ?? null,
          },
        });
      } else {
        // Create new fee config
        await this.prisma.sessionFeeConfig.create({
          data: {
            sessionId: id,
            feeType: updateSessionDto.feeConfig.feeType,
            maleFee: updateSessionDto.feeConfig.maleFee ?? null,
            femaleFee: updateSessionDto.feeConfig.femaleFee ?? null,
            notes: updateSessionDto.feeConfig.notes ?? null,
          },
        });
      }
    }
  }
}
