import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AddressMappingService } from './address-mapping.service';
import { VENUE_PUBLIC_OMIT } from './venue-public-omit.constant';
import { VenueSearchService } from './services/venue-search.service';
import { VenuePriceBooksService } from './services/venue-price-books.service';
import { VenueManagersService } from './services/venue-managers.service';
import { VenueWriteService } from './services/venue-write.service';

export { VENUE_PUBLIC_OMIT };

@Injectable()
export class VenuesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly addressMapping: AddressMappingService,
    private readonly search: VenueSearchService,
    private readonly priceBooks: VenuePriceBooksService,
    private readonly managers: VenueManagersService,
    private readonly writes: VenueWriteService
  ) {}

  searchVenues(...args: Parameters<VenueSearchService['searchVenues']>) {
    return this.search.searchVenues(...args);
  }

  async findAll(filters?: { page?: number; limit?: number }) {
    const page = filters?.page || 1;
    const limit = filters?.limit || 12;
    const skip = (page - 1) * limit;

    const [venues, total] = await Promise.all([
      this.prisma.venue.findMany({
        orderBy: { name: 'asc' },
        skip,
        take: limit,
        omit: VENUE_PUBLIC_OMIT,
      }),
      this.prisma.venue.count(),
    ]);

    return {
      data: venues,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(idOrSlug: string) {
    // Try by id first, then by slug
    return this.prisma.venue.findFirst({
      where: {
        OR: [{ id: idOrSlug }, { slug: idOrSlug }],
      },
    });
  }

  findPriceBooks(
    ...args: Parameters<VenuePriceBooksService['findPriceBooks']>
  ) {
    return this.priceBooks.findPriceBooks(...args);
  }

  createPriceBook(
    ...args: Parameters<VenuePriceBooksService['createPriceBook']>
  ) {
    return this.priceBooks.createPriceBook(...args);
  }

  findPriceBook(...args: Parameters<VenuePriceBooksService['findPriceBook']>) {
    return this.priceBooks.findPriceBook(...args);
  }

  updatePriceBook(
    ...args: Parameters<VenuePriceBooksService['updatePriceBook']>
  ) {
    return this.priceBooks.updatePriceBook(...args);
  }

  deletePriceBook(
    ...args: Parameters<VenuePriceBooksService['deletePriceBook']>
  ) {
    return this.priceBooks.deletePriceBook(...args);
  }

  createPriceRule(
    ...args: Parameters<VenuePriceBooksService['createPriceRule']>
  ) {
    return this.priceBooks.createPriceRule(...args);
  }

  updatePriceRule(
    ...args: Parameters<VenuePriceBooksService['updatePriceRule']>
  ) {
    return this.priceBooks.updatePriceRule(...args);
  }

  deletePriceRule(
    ...args: Parameters<VenuePriceBooksService['deletePriceRule']>
  ) {
    return this.priceBooks.deletePriceRule(...args);
  }

  calculateRentalPrice(
    ...args: Parameters<VenuePriceBooksService['calculateRentalPrice']>
  ) {
    return this.priceBooks.calculateRentalPrice(...args);
  }

  findManagedByUser(
    ...args: Parameters<VenueManagersService['findManagedByUser']>
  ) {
    return this.managers.findManagedByUser(...args);
  }

  findManagers(...args: Parameters<VenueManagersService['findManagers']>) {
    return this.managers.findManagers(...args);
  }

  searchManagerCandidates(
    ...args: Parameters<VenueManagersService['searchManagerCandidates']>
  ) {
    return this.managers.searchManagerCandidates(...args);
  }

  addManager(...args: Parameters<VenueManagersService['addManager']>) {
    return this.managers.addManager(...args);
  }

  updateManager(...args: Parameters<VenueManagersService['updateManager']>) {
    return this.managers.updateManager(...args);
  }

  removeManager(...args: Parameters<VenueManagersService['removeManager']>) {
    return this.managers.removeManager(...args);
  }

  updateRentalSettings(
    ...args: Parameters<VenueManagersService['updateRentalSettings']>
  ) {
    return this.managers.updateRentalSettings(...args);
  }

  create(...args: Parameters<VenueWriteService['create']>) {
    return this.writes.create(...args);
  }

  findOrCreate(...args: Parameters<VenueWriteService['findOrCreate']>) {
    return this.writes.findOrCreate(...args);
  }

  createBulk(...args: Parameters<VenueWriteService['createBulk']>) {
    return this.writes.createBulk(...args);
  }

  update(...args: Parameters<VenueWriteService['update']>) {
    return this.writes.update(...args);
  }

  async remove(id: string) {
    return this.prisma.venue.delete({
      where: { id },
    });
  }

  /**
   * Canonical list of new-era Tỉnh/Thành phố -> Phường/Xã, for the
   * newDistrict/newCity dropdowns in venue forms (replacing free text).
   */
  getNewAdminUnits() {
    return this.addressMapping.getNewAdminUnits();
  }

  backfillSlugs(...args: Parameters<VenueWriteService['backfillSlugs']>) {
    return this.writes.backfillSlugs(...args);
  }

  backfillSearchTerms(
    ...args: Parameters<VenueWriteService['backfillSearchTerms']>
  ) {
    return this.writes.backfillSearchTerms(...args);
  }
}
