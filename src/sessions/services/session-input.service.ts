import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateSessionDto,
  SessionLocationType,
} from '../dto/create-session.dto';
import { Prisma, SportType } from '@prisma/client';
import {
  DEFAULT_SPORT_TYPE,
  normalizeSportType,
  resolveVenueSportTypes,
} from '../../common/utils/sport.utils';
import { SportAvailabilityService } from '../../feature-flags/sport-availability.service';
import { generateSessionAccessCode } from '../utils/session-access-code.util';

/** Input normalisation shared by create, update and bulk creation: access codes, sport type and location resolution. */
@Injectable()
export class SessionInputService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sportAvailability: SportAvailabilityService
  ) {}

  /**
   * Generates a unique uppercase 8-character access code for an internal session.
   */
  async generateUniqueSessionAccessCode(
    client: Prisma.TransactionClient | PrismaService = this.prisma
  ): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = generateSessionAccessCode(8);
      const existing = await client.session.findUnique({
        where: { accessCode: code },
        select: { id: true },
      });
      if (!existing) {
        return code;
      }
    }
    return generateSessionAccessCode(10);
  }

  /**
   * Resolves a session's sport. An explicitly requested sport must be offered by the
   * venue; when the client sends none (older clients), the venue decides.
   * `currentSportType` is the stored sport on updates, which stays allowed even
   * when that sport is switched off.
   */
  async resolveSessionSportType(
    venueId: string | null | undefined,
    requestedSportType: SportType | undefined,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
    currentSportType?: SportType
  ): Promise<SportType> {
    const sportType = await this.matchVenueSport(
      venueId,
      requestedSportType,
      client
    );
    await this.sportAvailability.assertAvailable(sportType, currentSportType);
    return sportType;
  }

  private async matchVenueSport(
    venueId: string | null | undefined,
    requestedSportType: SportType | undefined,
    client: Prisma.TransactionClient | PrismaService
  ): Promise<SportType> {
    if (!venueId) return requestedSportType ?? DEFAULT_SPORT_TYPE;

    const venue = await client.venue.findUnique({
      where: { id: venueId },
      select: { id: true, name: true, sportType: true, sportTypes: true },
    });

    if (!venue) {
      throw new NotFoundException('Venue not found');
    }

    const supported = resolveVenueSportTypes(venue);

    if (!requestedSportType) {
      return supported.includes(DEFAULT_SPORT_TYPE)
        ? DEFAULT_SPORT_TYPE
        : normalizeSportType(venue.sportType);
    }

    if (!supported.includes(requestedSportType)) {
      throw new BadRequestException(
        `Venue "${venue.name}" does not support ${requestedSportType}`
      );
    }

    return requestedSportType;
  }

  normalizeReferenceVideoUrl(
    value: string | null | undefined
  ): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;

    const trimmed = value.trim();
    if (!trimmed) return null;

    try {
      const url = new URL(trimmed);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('Invalid protocol');
      }
      return trimmed;
    } catch {
      throw new BadRequestException(
        'referenceVideoUrl must be a valid http or https URL'
      );
    }
  }

  private normalizeCustomLocation(value: string | undefined): string {
    const normalized = value?.trim();
    if (!normalized || normalized.length < 2) {
      throw new BadRequestException(
        'location must contain at least 2 characters when locationType is CUSTOM'
      );
    }
    return normalized;
  }

  private normalizeOptionalLocationPart(
    value: string | undefined
  ): string | null {
    return value?.trim() || null;
  }

  async resolveSessionLocation(
    input: Pick<
      CreateSessionDto,
      'locationType' | 'venueId' | 'venue' | 'location' | 'customLocation'
    >,
    prismaClient: PrismaService | Prisma.TransactionClient = this.prisma
  ): Promise<{
    venueId?: string;
    location?: string;
    venueSearchText: string;
    customLocationName: string | null;
    customLocationAddress: string | null;
    customLocationPlaceId: string | null;
    customLocationLat: number | null;
    customLocationLng: number | null;
    customLocationDistrict: string | null;
    customLocationCity: string | null;
  }> {
    if (
      input.locationType === SessionLocationType.CUSTOM ||
      input.customLocation
    ) {
      if (input.locationType === SessionLocationType.VENUE) {
        throw new BadRequestException(
          'customLocation must be omitted when locationType is VENUE'
        );
      }
      if (input.venueId || input.venue) {
        throw new BadRequestException(
          'venueId and venue must be omitted when locationType is CUSTOM'
        );
      }
      const customLocation = input.customLocation;
      const name = this.normalizeCustomLocation(
        customLocation?.name ?? input.location
      );
      const address = this.normalizeOptionalLocationPart(
        customLocation?.address
      );
      const placeId = this.normalizeOptionalLocationPart(
        customLocation?.placeId
      );
      const district = this.normalizeOptionalLocationPart(
        customLocation?.district
      );
      const city = this.normalizeOptionalLocationPart(customLocation?.city);
      const lat = customLocation?.lat;
      const lng = customLocation?.lng;
      const hasLat = lat !== undefined;
      const hasLng = lng !== undefined;

      if (hasLat !== hasLng) {
        throw new BadRequestException(
          'customLocation.lat and customLocation.lng must be provided together'
        );
      }
      if (
        (hasLat && (lat < -90 || lat > 90)) ||
        (hasLng && (lng < -180 || lng > 180))
      ) {
        throw new BadRequestException('customLocation coordinates are invalid');
      }

      return {
        location: name,
        venueSearchText: [address, district, city].filter(Boolean).join(' '),
        customLocationName: name,
        customLocationAddress: address,
        customLocationPlaceId: placeId,
        customLocationLat: customLocation?.lat ?? null,
        customLocationLng: customLocation?.lng ?? null,
        customLocationDistrict: district,
        customLocationCity: city,
      };
    }

    if (
      input.locationType === SessionLocationType.VENUE ||
      (!input.locationType && input.venueId)
    ) {
      if (!input.venueId) {
        throw new BadRequestException(
          'venueId is required when locationType is VENUE'
        );
      }
      if (input.venue) {
        throw new BadRequestException(
          'venue must be omitted when venueId is provided'
        );
      }

      const existingVenue = await prismaClient.venue.findUnique({
        where: { id: input.venueId },
        select: { id: true, name: true, address: true },
      });
      if (!existingVenue) {
        throw new NotFoundException('Venue not found');
      }

      return {
        venueId: existingVenue.id,
        location: existingVenue.address || existingVenue.name,
        venueSearchText: `${existingVenue.name} ${existingVenue.address}`,
        customLocationName: null,
        customLocationAddress: null,
        customLocationPlaceId: null,
        customLocationLat: null,
        customLocationLng: null,
        customLocationDistrict: null,
        customLocationCity: null,
      };
    }

    // Backward compatibility for existing clients that still submit a venue
    // snapshot. New clients should submit locationType + venueId instead.
    if (input.venue) {
      let existingVenue = await prismaClient.venue.findUnique({
        where: { placeId: input.venue.placeId },
      });
      if (!existingVenue) {
        existingVenue = await prismaClient.venue.create({
          data: {
            placeId: input.venue.placeId,
            name: input.venue.name,
            address: input.venue.address,
            lat: input.venue.lat,
            lng: input.venue.lng,
            district: input.venue.district,
            city: input.venue.city,
          },
        });
      }
      return {
        venueId: existingVenue.id,
        location: input.location?.trim() || input.venue.address,
        venueSearchText: `${existingVenue.name} ${existingVenue.address}`,
        customLocationName: null,
        customLocationAddress: null,
        customLocationPlaceId: null,
        customLocationLat: null,
        customLocationLng: null,
        customLocationDistrict: null,
        customLocationCity: null,
      };
    }

    const legacyLocation = input.location?.trim();
    return {
      location: legacyLocation || undefined,
      venueSearchText: '',
      customLocationName: legacyLocation || null,
      customLocationAddress: null,
      customLocationPlaceId: null,
      customLocationLat: null,
      customLocationLng: null,
      customLocationDistrict: null,
      customLocationCity: null,
    };
  }
}
