import { Injectable } from '@nestjs/common';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CalculateVenueRentalPriceDto,
  CreateVenuePriceBookDto,
  CreateVenuePriceRuleDto,
  UpdateVenuePriceBookDto,
  UpdateVenuePriceRuleDto,
} from '../dto/venue-pricing.dto';
import { VenuePricingService } from '../../venue-rentals/venue-pricing.service';
import { VenueAccessService } from '../venue-access.service';
import {
  buildPriceBookData,
  buildPriceRuleData,
  validatePriceRule,
} from '../venue-price-rule.util';

const PRICE_BOOK_COURT_SELECT = {
  select: { id: true, name: true, code: true },
  orderBy: { displayOrder: 'asc' },
} as const;

/** Venue price books and price rules, plus rental price calculation. */
@Injectable()
export class VenuePriceBooksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricingService: VenuePricingService,
    private readonly venueAccess: VenueAccessService
  ) {}

  async findPriceBooks(venueId: string) {
    await this.ensureVenueExists(venueId);

    return this.prisma.venuePriceBook.findMany({
      where: { venueId },
      include: {
        rules: { orderBy: [{ priority: 'desc' }, { startMinute: 'asc' }] },
        courts: PRICE_BOOK_COURT_SELECT,
      },
      orderBy: [
        { isActive: 'desc' },
        { priority: 'desc' },
        { effectiveFrom: 'desc' },
      ],
    });
  }

  async createPriceBook(
    venueId: string,
    dto: CreateVenuePriceBookDto,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertManager(venueId, userId, role);
    await this.ensureVenueExists(venueId);
    const courtIds = await this.resolvePriceBookCourtIds(venueId, dto.courtIds);

    return this.prisma.venuePriceBook.create({
      data: {
        ...buildPriceBookData(venueId, dto),
        courts: courtIds
          ? { connect: courtIds.map((id) => ({ id })) }
          : undefined,
      },
      include: {
        rules: true,
        courts: PRICE_BOOK_COURT_SELECT,
      },
    });
  }

  async findPriceBook(venueId: string, priceBookId: string) {
    return this.ensurePriceBook(venueId, priceBookId);
  }

  async updatePriceBook(
    venueId: string,
    priceBookId: string,
    dto: UpdateVenuePriceBookDto,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertManager(venueId, userId, role);
    await this.ensurePriceBook(venueId, priceBookId);
    const courtIds = await this.resolvePriceBookCourtIds(venueId, dto.courtIds);

    return this.prisma.venuePriceBook.update({
      where: { id: priceBookId },
      data: {
        name: dto.name,
        currency: dto.currency,
        effectiveFrom: dto.effectiveFrom
          ? new Date(dto.effectiveFrom)
          : undefined,
        effectiveTo:
          dto.effectiveTo === undefined
            ? undefined
            : dto.effectiveTo
              ? new Date(dto.effectiveTo)
              : null,
        isActive: dto.isActive,
        priority: dto.priority,
        notes: dto.notes,
        priceImageUrl: dto.priceImageUrl,
        priceImagePublicId: dto.priceImagePublicId,
        courts: courtIds ? { set: courtIds.map((id) => ({ id })) } : undefined,
      },
      include: {
        rules: { orderBy: [{ priority: 'desc' }, { startMinute: 'asc' }] },
        courts: PRICE_BOOK_COURT_SELECT,
      },
    });
  }

  async deletePriceBook(
    venueId: string,
    priceBookId: string,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertManager(venueId, userId, role);
    await this.ensurePriceBook(venueId, priceBookId);

    await this.prisma.venuePriceBook.delete({
      where: { id: priceBookId },
    });

    return { message: 'Price book deleted successfully' };
  }

  async createPriceRule(
    venueId: string,
    priceBookId: string,
    dto: CreateVenuePriceRuleDto,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertManager(venueId, userId, role);
    await this.ensurePriceBook(venueId, priceBookId);
    validatePriceRule(dto);

    return this.prisma.venuePriceRule.create({
      data: buildPriceRuleData(priceBookId, dto),
    });
  }

  async updatePriceRule(
    venueId: string,
    priceBookId: string,
    ruleId: string,
    dto: UpdateVenuePriceRuleDto,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertManager(venueId, userId, role);
    await this.ensurePriceBook(venueId, priceBookId);
    const existing = await this.prisma.venuePriceRule.findFirst({
      where: { id: ruleId, priceBookId },
    });

    if (!existing) {
      throw new NotFoundException('Price rule not found');
    }

    const merged = { ...existing, ...dto };
    validatePriceRule(merged);

    return this.prisma.venuePriceRule.update({
      where: { id: ruleId },
      data: {
        dayType: dto.dayType,
        daysOfWeek: dto.daysOfWeek,
        specificDate:
          dto.specificDate === undefined
            ? undefined
            : dto.specificDate
              ? new Date(dto.specificDate)
              : null,
        startMinute: dto.startMinute,
        endMinute: dto.endMinute,
        customerType: dto.customerType,
        isStudent: dto.isStudent,
        pricePerHour: dto.pricePerHour,
        minimumMinutes: dto.minimumMinutes,
        billingStepMinutes: dto.billingStepMinutes,
        priority: dto.priority,
        notes: dto.notes,
      },
    });
  }

  async deletePriceRule(
    venueId: string,
    priceBookId: string,
    ruleId: string,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertManager(venueId, userId, role);
    await this.ensurePriceBook(venueId, priceBookId);
    const existing = await this.prisma.venuePriceRule.findFirst({
      where: { id: ruleId, priceBookId },
    });

    if (!existing) {
      throw new NotFoundException('Price rule not found');
    }

    await this.prisma.venuePriceRule.delete({ where: { id: ruleId } });
    return { message: 'Price rule deleted successfully' };
  }

  async calculateRentalPrice(
    venueId: string,
    dto: CalculateVenueRentalPriceDto
  ) {
    return this.pricingService.calculate(venueId, dto);
  }

  private async ensureVenueExists(venueId: string) {
    const venue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      select: { id: true },
    });

    if (!venue) {
      throw new NotFoundException('Venue not found');
    }

    return venue;
  }

  /** Validates that every court belongs to the venue; undefined = untouched. */
  private async resolvePriceBookCourtIds(
    venueId: string,
    courtIds?: string[]
  ): Promise<string[] | undefined> {
    if (courtIds === undefined) return undefined;
    const unique = [...new Set(courtIds)];
    if (unique.length === 0) return [];
    const count = await this.prisma.venueCourt.count({
      where: { venueId, id: { in: unique } },
    });
    if (count !== unique.length) {
      throw new BadRequestException('courtIds must belong to this venue');
    }
    return unique;
  }

  private async ensurePriceBook(venueId: string, priceBookId: string) {
    const priceBook = await this.prisma.venuePriceBook.findFirst({
      where: { id: priceBookId, venueId },
      include: {
        rules: { orderBy: [{ priority: 'desc' }, { startMinute: 'asc' }] },
        courts: PRICE_BOOK_COURT_SELECT,
      },
    });

    if (!priceBook) {
      throw new NotFoundException('Price book not found');
    }

    return priceBook;
  }
}
