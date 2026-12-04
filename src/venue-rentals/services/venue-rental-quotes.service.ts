import { Injectable } from '@nestjs/common';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  VenueRentalSelectionMode,
  VenueRentalStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateRentalProposalDto } from '../dto/venue-rental.dto';
import { VenueCourtsService } from '../venue-courts.service';
import { VenuePricingService } from '../venue-pricing.service';
import { VenueRentalCoreService } from './venue-rental-core.service';

/** Rental quotes and court availability. */
@Injectable()
export class VenueRentalQuotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: VenuePricingService,
    private readonly courts: VenueCourtsService,
    private readonly core: VenueRentalCoreService
  ) {}

  async createQuote(
    venueId: string,
    dto: CreateRentalProposalDto,
    requesterId: string
  ) {
    const venue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        rentalEnabled: true,
        courtSelectionEnabled: true,
        timezone: true,
      },
    });
    if (!venue) throw new NotFoundException('Venue not found');
    if (!venue.rentalEnabled) {
      throw this.core.conflict(
        'RENTAL_DISABLED',
        'Online rental is not enabled for this venue'
      );
    }

    if (dto.segments) {
      return this.createSegmentedQuote(venueId, dto, requesterId, venue);
    }
    const calculation = await this.pricing.calculate(venueId, {
      ...dto,
      requireFuture: true,
    });
    if (!venue.courtSelectionEnabled) {
      // Court-selection venues are covered by per-court holds; here nothing
      // else stops one player stacking requests for the same hours.
      await this.assertNoOverlappingRequest(
        requesterId,
        venueId,
        calculation.startTime,
        calculation.endTime
      );
    }
    const selectionMode = venue.courtSelectionEnabled
      ? dto.selectionMode || VenueRentalSelectionMode.AUTO_ASSIGN
      : VenueRentalSelectionMode.AUTO_ASSIGN;
    const expiresAt = new Date(
      Date.now() + (venue.courtSelectionEnabled ? 10 : 30) * 60 * 1000
    );
    return this.prisma.$transaction(async (tx) => {
      const quote = await tx.venueRentalQuote.create({
        data: {
          venueId,
          requesterId,
          startTime: calculation.startTime,
          endTime: calculation.endTime,
          numberOfCourts: dto.numberOfCourts,
          customerType: dto.customerType,
          currency: calculation.currency,
          totalAmount: calculation.totalAmount,
          priceBookId: calculation.priceBookId,
          breakdown: {
            version: calculation.version,
            items: calculation.breakdown,
          } as unknown as Prisma.InputJsonValue,
          selectionMode,
          requestedCourtIds: venue.courtSelectionEnabled
            ? dto.courtIds || []
            : [],
          expiresAt,
        },
      });
      if (!venue.courtSelectionEnabled) return quote;
      const courtIds = await this.courts.holdForQuote(tx, {
        quoteId: quote.id,
        venueId,
        startTime: calculation.startTime,
        endTime: calculation.endTime,
        numberOfCourts: dto.numberOfCourts,
        selectionMode,
        courtIds: dto.courtIds,
        expiresAt,
        timezone: venue.timezone,
        requesterId,
      });
      return tx.venueRentalQuote.update({
        where: { id: quote.id },
        data: { requestedCourtIds: courtIds },
      });
    });
  }

  /**
   * Different time ranges on different courts of one day, in one quote. The
   * single-range columns keep the envelope (earliest start, latest end, number
   * of distinct courts) so every start/end-based rule — cancel cutoff,
   * refunds, completion, list filters — and older clients keep working.
   */
  private async createSegmentedQuote(
    venueId: string,
    dto: CreateRentalProposalDto,
    requesterId: string,
    venue: { courtSelectionEnabled: boolean; timezone: string }
  ) {
    if (!venue.courtSelectionEnabled) {
      throw new BadRequestException({
        code: 'SEGMENTS_UNSUPPORTED',
        message: 'Multi-segment rentals need court selection to be enabled',
      });
    }
    const calculation = await this.pricing.calculateSegments(venueId, {
      segments: dto.segments!,
      customerType: dto.customerType,
      requireFuture: true,
    });
    const storedSegments = await this.core.labelSegments(
      venueId,
      calculation.courtIds,
      calculation.segments
    );
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    return this.prisma.$transaction(async (tx) => {
      const quote = await tx.venueRentalQuote.create({
        data: {
          venueId,
          requesterId,
          startTime: calculation.startTime,
          endTime: calculation.endTime,
          numberOfCourts: calculation.courtIds.length,
          customerType: dto.customerType,
          currency: calculation.currency,
          totalAmount: calculation.totalAmount,
          priceBookId: calculation.priceBookId,
          breakdown: {
            version: calculation.version,
            items: calculation.breakdown,
          } as unknown as Prisma.InputJsonValue,
          selectionMode: VenueRentalSelectionMode.SELECT_COURTS,
          requestedCourtIds: calculation.courtIds,
          segments: storedSegments as unknown as Prisma.InputJsonValue,
          expiresAt,
        },
      });
      // Advisory day locks stack within the transaction, so one hold per
      // segment is safe; all segments share a day.
      for (const segment of calculation.segments) {
        await this.courts.holdForQuote(tx, {
          quoteId: quote.id,
          venueId,
          startTime: new Date(segment.startTime),
          endTime: new Date(segment.endTime),
          numberOfCourts: segment.numberOfCourts,
          selectionMode: VenueRentalSelectionMode.SELECT_COURTS,
          courtIds: segment.courtIds,
          expiresAt,
          timezone: venue.timezone,
          requesterId,
        });
      }
      return quote;
    });
  }

  async availability(venueId: string, startValue: string, endValue: string) {
    const venue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        id: true,
        numberOfCourts: true,
        rentalEnabled: true,
        timezone: true,
      },
    });
    if (!venue) throw new NotFoundException('Venue not found');
    const { start: startTime, end: endTime } = this.pricing.validateTimeRange(
      startValue,
      endValue,
      venue.timezone,
      true
    );

    const rentals = await this.prisma.venueRentalRequest.findMany({
      where: {
        venueId,
        status: {
          in: [VenueRentalStatus.AWAITING_DEPOSIT, VenueRentalStatus.CONFIRMED],
        },
        confirmedStartTime: { lt: endTime },
        confirmedEndTime: { gt: startTime },
      },
      select: {
        confirmedStartTime: true,
        confirmedEndTime: true,
        confirmedNumberOfCourts: true,
      },
    });
    const reservedCourts = this.core.maxConcurrentCourts(
      rentals,
      startTime,
      endTime
    );
    const capacity = venue.numberOfCourts || 0;
    return {
      venueId,
      rentalEnabled: venue.rentalEnabled,
      capacity,
      reservedCourts,
      availableCourts: Math.max(0, capacity - reservedCourts),
      startTime,
      endTime,
    };
  }

  private async assertNoOverlappingRequest(
    requesterId: string,
    venueId: string,
    startTime: Date,
    endTime: Date
  ) {
    const overlapping = await this.prisma.venueRentalRequest.findFirst({
      where: {
        venueId,
        requesterId,
        status: {
          in: [
            VenueRentalStatus.PENDING,
            VenueRentalStatus.COUNTER_OFFERED,
            VenueRentalStatus.AWAITING_DEPOSIT,
            VenueRentalStatus.CONFIRMED,
          ],
        },
        OR: [
          {
            confirmedStartTime: { lt: endTime },
            confirmedEndTime: { gt: startTime },
          },
          {
            confirmedStartTime: null,
            quote: { startTime: { lt: endTime }, endTime: { gt: startTime } },
          },
        ],
      },
      select: { id: true },
    });
    if (overlapping) {
      throw this.core.conflict(
        'DUPLICATE_RENTAL',
        'You already have an open rental request for these hours'
      );
    }
  }
}
