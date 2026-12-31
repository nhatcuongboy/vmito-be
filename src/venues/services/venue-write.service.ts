import { Injectable } from '@nestjs/common';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, SportType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateVenueDto } from '../dto/create-venue.dto';
import { UpdateVenueDto } from '../dto/update-venue.dto';
import { generateSlug } from '../../common/utils/string.utils';
import { AddressMappingService } from '../address-mapping.service';
import {
  SPORT_PREFIX,
  buildVenueSearchTerms,
  type VenueSearchTermsInput,
} from '../venue-search-terms.util';
import { normalizeAdditionalPhones } from '../venue-phones.util';
import {
  DEFAULT_SPORT_TYPE,
  resolveVenueSportTypes,
} from '../../common/utils/sport.utils';

/** Venue create/update paths (slug, sport selection, search terms) and their backfills. */
@Injectable()
export class VenueWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly addressMapping: AddressMappingService
  ) {}

  /**
   * Reconciles the primary sport with the list of supported sports so that
   * `sportTypes` always contains `sportType`.
   */
  private resolveSportSelection(
    input: { sportType?: SportType | null; sportTypes?: SportType[] | null },
    existing?: { sportType: SportType; sportTypes: SportType[] }
  ): { sportType: SportType; sportTypes: SportType[] } {
    const fallback = existing
      ? {
          sportType: existing.sportType,
          sportTypes: resolveVenueSportTypes(existing),
        }
      : { sportType: DEFAULT_SPORT_TYPE, sportTypes: [DEFAULT_SPORT_TYPE] };

    if (input.sportTypes?.length) {
      const sportTypes = Array.from(new Set(input.sportTypes));
      const requestedPrimary = input.sportType ?? fallback.sportType;
      const sportType = sportTypes.includes(requestedPrimary)
        ? requestedPrimary
        : sportTypes[0];
      return { sportType, sportTypes };
    }

    if (input.sportType) {
      const sportTypes = fallback.sportTypes.includes(input.sportType)
        ? fallback.sportTypes
        : [input.sportType];
      return { sportType: input.sportType, sportTypes };
    }

    return fallback;
  }

  /**
   * Generate a unique venue slug from the venue name.
   * Prepends the sport prefix (e.g. "Sân cầu lông") since raw venue names
   * don't include it.
   * Format: "san-cau-long-" + generateSlug(name) + "-" + random5chars
   * If a collision occurs, regenerate with a new random suffix.
   */
  private async generateUniqueSlug(
    name: string,
    sportType: SportType = SportType.BADMINTON
  ): Promise<string> {
    const base = generateSlug(`${SPORT_PREFIX[sportType].label} ${name}`);
    let slug = base;
    let attempts = 0;

    while (attempts < 10) {
      const existing = await this.prisma.venue.findUnique({
        where: { slug },
      });

      if (!existing) {
        return slug;
      }

      // Collision detected, append random suffix
      slug = `${base}-${Math.random().toString(36).substring(2, 7)}`;
      attempts++;
    }

    return slug;
  }

  /** @see buildVenueSearchTerms — kept as a method for the existing call sites. */
  private buildSearchTerms(venue: VenueSearchTermsInput): string {
    return buildVenueSearchTerms(venue);
  }

  async create(createVenueDto: CreateVenueDto) {
    // Check for duplicate placeId
    if (createVenueDto.placeId) {
      const existing = await this.findByPlaceId(createVenueDto.placeId);
      if (existing) {
        throw new ConflictException(
          'A venue with this location already exists.'
        );
      }
    }

    return this.createVenueRecord(createVenueDto);
  }

  async findOrCreate(createVenueDto: CreateVenueDto) {
    if (createVenueDto.placeId) {
      const existing = await this.findByPlaceId(createVenueDto.placeId);
      if (existing) {
        return existing;
      }
    }

    try {
      return await this.createVenueRecord(createVenueDto);
    } catch (error) {
      if (
        createVenueDto.placeId &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await this.findByPlaceId(createVenueDto.placeId);
        if (existing) {
          return existing;
        }
      }

      throw error;
    }
  }

  private findByPlaceId(placeId: string) {
    return this.prisma.venue.findUnique({
      where: { placeId },
    });
  }

  private async createVenueRecord(createVenueDto: CreateVenueDto) {
    const district = createVenueDto.district
      ? createVenueDto.district.trim()
      : createVenueDto.district;
    const city = createVenueDto.city
      ? createVenueDto.city.trim()
      : createVenueDto.city;

    const { streetAddress, wardOld } = this.addressMapping.extractStreetAndWard(
      createVenueDto.address || '',
      district || createVenueDto.district || '',
      city || createVenueDto.city || ''
    );

    // newDistrict/newCity: explicit value wins; otherwise auto-resolve from
    // the CSV mapping. `newAddress` is never accepted from the client — it is
    // always derived below from streetAddress + newDistrict + newCity.
    let newDistrict = createVenueDto.newDistrict;
    let newCity = createVenueDto.newCity;
    if (!newDistrict && !newCity) {
      const resolved = this.addressMapping.resolve(
        createVenueDto.address || '',
        district || createVenueDto.district || '',
        city || createVenueDto.city || '',
        streetAddress
      );
      if (resolved?.newDistrict) newDistrict = resolved.newDistrict;
      if (resolved?.newCity) newCity = resolved.newCity;
    }
    const newAddress =
      newDistrict || newCity
        ? [streetAddress, newDistrict, newCity].filter(Boolean).join(', ')
        : undefined;

    const sportSelection = this.resolveSportSelection(createVenueDto);
    const slug = await this.generateUniqueSlug(
      createVenueDto.name,
      sportSelection.sportType
    );

    return this.prisma.venue.create({
      data: {
        ...createVenueDto,
        additionalPhones: normalizeAdditionalPhones(
          createVenueDto.additionalPhones,
          createVenueDto.phone
        ),
        ...sportSelection,
        slug,
        district,
        city,
        streetAddress,
        wardOld,
        newAddress,
        newDistrict,
        newCity,
        searchTerms: this.buildSearchTerms({
          name: createVenueDto.name,
          ...sportSelection,
          address: createVenueDto.address,
          district,
          city,
          newAddress,
          newDistrict,
          newCity,
        }),
      },
    });
  }

  async createBulk(createBulkVenueDto: { venues: CreateVenueDto[] }) {
    // For bulk creation, generate slugs individually to ensure uniqueness
    const results: Awaited<ReturnType<typeof this.prisma.venue.create>>[] = [];
    for (const venue of createBulkVenueDto.venues) {
      const district = venue.district ? venue.district.trim() : venue.district;
      const city = venue.city ? venue.city.trim() : venue.city;

      const sportSelection = this.resolveSportSelection(venue);
      const slug = await this.generateUniqueSlug(
        venue.name,
        sportSelection.sportType
      );

      const { streetAddress, wardOld } =
        this.addressMapping.extractStreetAndWard(
          venue.address || '',
          district || venue.district || '',
          city || venue.city || ''
        );

      // newDistrict/newCity: explicit value wins; otherwise auto-resolve from
      // the CSV mapping. `newAddress` is always derived below.
      let newDistrict = venue.newDistrict;
      let newCity = venue.newCity;
      if (!newDistrict && !newCity) {
        const resolved = this.addressMapping.resolve(
          venue.address || '',
          district || venue.district || '',
          city || venue.city || '',
          streetAddress
        );
        if (resolved?.newDistrict) newDistrict = resolved.newDistrict;
        if (resolved?.newCity) newCity = resolved.newCity;
      }
      const newAddress =
        newDistrict || newCity
          ? [streetAddress, newDistrict, newCity].filter(Boolean).join(', ')
          : undefined;

      try {
        const created = await this.prisma.venue.create({
          data: {
            ...venue,
            additionalPhones: normalizeAdditionalPhones(
              venue.additionalPhones,
              venue.phone
            ),
            ...sportSelection,
            slug,
            district,
            city,
            streetAddress,
            wardOld,
            newAddress,
            newDistrict,
            newCity,
            searchTerms: this.buildSearchTerms({
              name: venue.name,
              ...sportSelection,
              address: venue.address,
              district,
              city,
              newAddress,
              newDistrict,
              newCity,
            }),
          },
        });
        results.push(created);
      } catch {
        // Skip duplicates (e.g. duplicate placeId)
      }
    }

    return {
      message: 'Bulk created successfully',
      count: results.length,
    };
  }

  async update(id: string, updateVenueDto: UpdateVenueDto) {
    const district = updateVenueDto.district
      ? updateVenueDto.district.trim()
      : updateVenueDto.district;
    const city = updateVenueDto.city
      ? updateVenueDto.city.trim()
      : updateVenueDto.city;

    const existing = await this.prisma.venue.findUnique({
      where: { id },
      select: {
        name: true,
        phone: true,
        additionalPhones: true,
        sportType: true,
        sportTypes: true,
        address: true,
        streetAddress: true,
        district: true,
        city: true,
        newAddress: true,
        newDistrict: true,
        newCity: true,
      },
    });
    if (!existing) {
      throw new NotFoundException('Venue not found');
    }

    const mergedAddress = updateVenueDto.address ?? existing.address;
    const addressChanged =
      updateVenueDto.address !== undefined &&
      updateVenueDto.address !== existing.address;

    // Ward extraction needs the district/city context to recognise a ward
    // written without its "Phường/Xã" prefix, so merge those the same way.
    const mergedDistrict = district || existing.district || '';
    const mergedCity = city || existing.city || '';

    // Street is invariant across the admin reform, so only re-extract it (and
    // wardOld) when the underlying `address` text actually changed; otherwise
    // reuse the persisted value.
    const streetInfo = addressChanged
      ? this.addressMapping.extractStreetAndWard(
          mergedAddress,
          mergedDistrict,
          mergedCity
        )
      : null;
    const streetAddress =
      streetInfo?.streetAddress ??
      existing.streetAddress ??
      this.addressMapping.extractStreetAndWard(
        mergedAddress,
        mergedDistrict,
        mergedCity
      ).streetAddress;

    // newDistrict/newCity: explicit DTO value wins; otherwise auto-resolve
    // from the CSV mapping when the old-address fields changed. `newAddress`
    // is never accepted from the client — always derived below.
    let newDistrict = updateVenueDto.newDistrict ?? existing.newDistrict;
    let newCity = updateVenueDto.newCity ?? existing.newCity;
    const addressFieldsChanged =
      updateVenueDto.address !== undefined ||
      updateVenueDto.district !== undefined ||
      updateVenueDto.city !== undefined;
    if (
      updateVenueDto.newDistrict === undefined &&
      updateVenueDto.newCity === undefined &&
      addressFieldsChanged
    ) {
      const resolved = this.addressMapping.resolve(
        mergedAddress,
        mergedDistrict,
        mergedCity,
        streetAddress
      );
      if (resolved?.newDistrict) newDistrict = resolved.newDistrict;
      if (resolved?.newCity) newCity = resolved.newCity;
    }
    const newAddress =
      newDistrict || newCity
        ? [streetAddress, newDistrict, newCity].filter(Boolean).join(', ')
        : undefined;

    const sportSelection = this.resolveSportSelection(updateVenueDto, existing);

    // Rebuild searchTerms from the merged (DTO over stored) values so
    // partial updates never drop existing fields from the search index.
    const searchTerms = this.buildSearchTerms({
      name: updateVenueDto.name ?? existing.name,
      ...sportSelection,
      address: mergedAddress,
      district: district ?? existing.district,
      city: city ?? existing.city,
      newAddress,
      newDistrict,
      newCity,
    });

    return this.prisma.venue.update({
      where: { id },
      data: {
        ...updateVenueDto,
        // Also re-checked when only `phone` changes (older apps send just that),
        // so the new primary number is never repeated among the extra ones.
        additionalPhones: normalizeAdditionalPhones(
          updateVenueDto.additionalPhones ?? existing.additionalPhones,
          updateVenueDto.phone ?? existing.phone
        ),
        ...sportSelection,
        ...(district !== undefined ? { district } : {}),
        ...(city !== undefined ? { city } : {}),
        streetAddress,
        ...(streetInfo ? { wardOld: streetInfo.wardOld } : {}),
        newAddress,
        newDistrict,
        newCity,
        searchTerms,
      },
    });
  }

  /**
   * Backfill slugs for existing venues that don't have a slug.
   * This is an admin-only one-time operation.
   */
  async backfillSlugs() {
    const venues = await this.prisma.venue.findMany({
      where: { slug: null },
      select: { id: true, name: true, sportType: true },
    });

    let updated = 0;
    for (const venue of venues) {
      const slug = await this.generateUniqueSlug(venue.name, venue.sportType);
      await this.prisma.venue.update({
        where: { id: venue.id },
        data: { slug },
      });
      updated++;
    }

    return {
      message: `Backfilled ${updated} venue slugs`,
      count: updated,
    };
  }

  /**
   * Rebuild searchTerms for all venues (adds the sport prefix tokens).
   * This is an admin-only one-time operation.
   */
  async backfillSearchTerms() {
    const venues = await this.prisma.venue.findMany({
      select: {
        id: true,
        name: true,
        sportType: true,
        sportTypes: true,
        address: true,
        district: true,
        city: true,
        newAddress: true,
        newDistrict: true,
        newCity: true,
      },
    });

    let updated = 0;
    for (const venue of venues) {
      await this.prisma.venue.update({
        where: { id: venue.id },
        data: { searchTerms: this.buildSearchTerms(venue) },
      });
      updated++;
    }

    return {
      message: `Backfilled ${updated} venue search terms`,
      count: updated,
    };
  }
}
