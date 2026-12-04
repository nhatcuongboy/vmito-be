import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import {
  Prisma,
  VenueCourtStatus,
  VenueRentalAllocationStatus,
  VenueRentalSelectionMode,
  VenueRentalStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import { VenuePricingService } from '../venue-pricing.service';
import { VenueCourtCalendarService } from './venue-court-calendar.service';
import { COURT_SLOT_MINUTES } from '../court-slot.constant';
import { subtractRanges } from '../court-ranges.util';

/** Court holds and allocations for quotes, requests and reschedules. */
@Injectable()
export class VenueCourtHoldsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly pricing: VenuePricingService,
    private readonly calendar: VenueCourtCalendarService
  ) {}

  async holdForQuote(
    tx: Prisma.TransactionClient,
    input: {
      quoteId: string;
      venueId: string;
      startTime: Date;
      endTime: Date;
      numberOfCourts: number;
      selectionMode: VenueRentalSelectionMode;
      courtIds?: string[];
      expiresAt: Date;
      timezone: string;
      /** Releases this requester's older, unused quote holds first. */
      requesterId?: string;
    }
  ) {
    await this.calendar.lockVenueDay(
      tx,
      input.venueId,
      input.startTime,
      input.timezone
    );
    await this.releaseExpiredVenueHolds(tx, input.venueId);
    if (input.requesterId) {
      await this.releaseRequesterQuoteHolds(
        tx,
        input.venueId,
        input.requesterId,
        input.quoteId
      );
    }
    await this.assertOpenRange(
      tx,
      input.venueId,
      input.startTime,
      input.endTime,
      input.timezone
    );
    const courtIds = await this.resolveCourts(tx, input);
    await tx.venueRentalCourtAllocation.createMany({
      data: courtIds.map((courtId) => ({
        venueId: input.venueId,
        courtId,
        quoteId: input.quoteId,
        startTime: input.startTime,
        endTime: input.endTime,
        status: VenueRentalAllocationStatus.HELD,
        expiresAt: input.expiresAt,
      })),
    });
    return courtIds;
  }

  async allocateRequest(
    tx: Prisma.TransactionClient,
    input: {
      requestId: string;
      venueId: string;
      startTime: Date;
      endTime: Date;
      numberOfCourts: number;
      selectionMode: VenueRentalSelectionMode;
      courtIds?: string[];
      timezone: string;
      status?: VenueRentalAllocationStatus;
      expiresAt?: Date | null;
    }
  ) {
    await this.calendar.lockVenueDay(
      tx,
      input.venueId,
      input.startTime,
      input.timezone
    );
    await this.releaseExpiredVenueHolds(tx, input.venueId);
    await this.assertOpenRange(
      tx,
      input.venueId,
      input.startTime,
      input.endTime,
      input.timezone
    );
    const courtIds = await this.resolveCourts(tx, input);
    await tx.venueRentalCourtAllocation.createMany({
      data: courtIds.map((courtId) => ({
        venueId: input.venueId,
        courtId,
        requestId: input.requestId,
        startTime: input.startTime,
        endTime: input.endTime,
        status: input.status || VenueRentalAllocationStatus.CONFIRMED,
        expiresAt: input.expiresAt,
      })),
    });
    return courtIds;
  }

  /**
   * A re-quote supersedes the requester's earlier quotes at this venue: their
   * holds would otherwise block the requester's own new selection for up to
   * the quote lifetime. The old quotes are expired too, so they can no longer
   * be submitted without the courts they priced.
   */
  async releaseRequesterQuoteHolds(
    tx: Prisma.TransactionClient,
    venueId: string,
    requesterId: string,
    exceptQuoteId: string
  ) {
    const now = new Date();
    const stale = await tx.venueRentalQuote.findMany({
      where: {
        venueId,
        requesterId,
        consumedAt: null,
        expiresAt: { gt: now },
        id: { not: exceptQuoteId },
      },
      select: { id: true },
    });
    if (!stale.length) return;
    const ids = stale.map((quote) => quote.id);
    await tx.venueRentalCourtAllocation.updateMany({
      where: { quoteId: { in: ids }, status: VenueRentalAllocationStatus.HELD },
      data: { status: VenueRentalAllocationStatus.RELEASED, releasedAt: now },
    });
    await tx.venueRentalQuote.updateMany({
      where: { id: { in: ids } },
      data: { expiresAt: now },
    });
  }

  /**
   * Keeps a submitted request's courts held while the venue reviews it, so
   * nobody else can quote and request the same cells meanwhile. The quote's
   * HELD rows are handed to the request and live until [until]; approval
   * replaces them with RESERVED/CONFIRMED rows.
   */
  holdForRequest(
    tx: Prisma.TransactionClient,
    quoteId: string,
    requestId: string,
    until: Date
  ) {
    return tx.venueRentalCourtAllocation.updateMany({
      where: { quoteId, status: VenueRentalAllocationStatus.HELD },
      data: { requestId, expiresAt: until },
    });
  }

  /** Every live allocation of a request, including a pending-review hold. */
  /**
   * Holds a new time for a confirmed booking while the customer decides. The
   * booking's own courts stay free for it, and the overlap constraint forbids
   * two active rows on a court even for one request, so only the part of the
   * new time outside the current booking is held. Returns the chosen courts.
   */
  async holdForReschedule(
    tx: Prisma.TransactionClient,
    input: {
      requestId: string;
      venueId: string;
      startTime: Date;
      endTime: Date;
      numberOfCourts: number;
      selectionMode: VenueRentalSelectionMode;
      courtIds?: string[];
      timezone: string;
      expiresAt: Date;
    }
  ) {
    await this.calendar.lockVenueDay(
      tx,
      input.venueId,
      input.startTime,
      input.timezone
    );
    await this.releaseExpiredVenueHolds(tx, input.venueId);
    await this.assertOpenRange(
      tx,
      input.venueId,
      input.startTime,
      input.endTime,
      input.timezone
    );
    const courtIds = await this.resolveCourts(tx, {
      ...input,
      ignoreRequestId: input.requestId,
    });
    const own = await tx.venueRentalCourtAllocation.findMany({
      where: {
        requestId: input.requestId,
        courtId: { in: courtIds },
        status: {
          in: [
            VenueRentalAllocationStatus.HELD,
            VenueRentalAllocationStatus.RESERVED,
            VenueRentalAllocationStatus.CONFIRMED,
          ],
        },
      },
      select: { courtId: true, startTime: true, endTime: true },
    });
    const pieces = courtIds.flatMap((courtId) =>
      subtractRanges(
        input.startTime,
        input.endTime,
        own.filter((row) => row.courtId === courtId)
      ).map((range) => ({
        venueId: input.venueId,
        courtId,
        requestId: input.requestId,
        startTime: range.startTime,
        endTime: range.endTime,
        status: VenueRentalAllocationStatus.HELD,
        expiresAt: input.expiresAt,
      }))
    );
    if (pieces.length) {
      await tx.venueRentalCourtAllocation.createMany({ data: pieces });
    }
    return courtIds;
  }

  /** Read-only: are all [courtIds] open and unbooked for this range? */
  async areCourtsFree(
    venueId: string,
    startTime: Date,
    endTime: Date,
    courtIds: string[],
    timezone: string
  ) {
    await this.assertOpenRange(
      this.prisma,
      venueId,
      startTime,
      endTime,
      timezone
    );
    const available = await this.findAvailableCourts(
      this.prisma,
      venueId,
      startTime,
      endTime
    );
    return courtIds.every((id) => available.some((court) => court.id === id));
  }

  /** Drops a reschedule's holds; the booking's own rows stay. */
  releaseRequestHolds(tx: Prisma.TransactionClient, requestId: string) {
    return tx.venueRentalCourtAllocation.updateMany({
      where: { requestId, status: VenueRentalAllocationStatus.HELD },
      data: {
        status: VenueRentalAllocationStatus.RELEASED,
        releasedAt: new Date(),
      },
    });
  }

  releaseRequestAllocations(tx: Prisma.TransactionClient, requestId: string) {
    return tx.venueRentalCourtAllocation.updateMany({
      where: {
        requestId,
        status: {
          in: [
            VenueRentalAllocationStatus.HELD,
            VenueRentalAllocationStatus.RESERVED,
            VenueRentalAllocationStatus.CONFIRMED,
          ],
        },
      },
      data: {
        status: VenueRentalAllocationStatus.RELEASED,
        releasedAt: new Date(),
      },
    });
  }

  async releaseExpiredHolds() {
    return this.prisma.venueRentalCourtAllocation.updateMany({
      where: {
        status: VenueRentalAllocationStatus.HELD,
        expiresAt: { lte: new Date() },
      },
      data: {
        status: VenueRentalAllocationStatus.RELEASED,
        releasedAt: new Date(),
      },
    });
  }

  async validateVisualSelection(venueId: string) {
    const [venue, activeCourts, periods, unresolved] = await Promise.all([
      this.access.ensureVenue(venueId),
      this.prisma.venueCourt.count({
        where: { venueId, status: VenueCourtStatus.ACTIVE },
      }),
      this.prisma.venueOperatingPeriod.count({ where: { venueId } }),
      this.prisma.venueRentalRequest.count({
        where: {
          venueId,
          status: {
            in: [
              VenueRentalStatus.AWAITING_DEPOSIT,
              VenueRentalStatus.CONFIRMED,
            ],
          },
          confirmedEndTime: { gt: new Date() },
          courtAllocations: {
            none: {
              status: {
                in: [
                  VenueRentalAllocationStatus.RESERVED,
                  VenueRentalAllocationStatus.CONFIRMED,
                ],
              },
            },
          },
        },
      }),
    ]);
    return {
      valid:
        activeCourts > 0 &&
        periods > 0 &&
        !venue.scheduleNeedsReview &&
        unresolved === 0,
      activeCourts,
      periods,
      scheduleNeedsReview: venue.scheduleNeedsReview,
      unresolvedBookings: unresolved,
    };
  }

  private async resolveCourts(
    tx: Prisma.TransactionClient,
    input: {
      venueId: string;
      startTime: Date;
      endTime: Date;
      numberOfCourts: number;
      selectionMode: VenueRentalSelectionMode;
      courtIds?: string[];
      /** A moved booking does not compete with its own current slot. */
      ignoreRequestId?: string;
    }
  ) {
    const available = await this.findAvailableCourts(
      tx,
      input.venueId,
      input.startTime,
      input.endTime,
      input.ignoreRequestId
    );
    if (input.selectionMode === VenueRentalSelectionMode.SELECT_COURTS) {
      const requested = [...new Set(input.courtIds || [])];
      if (requested.length !== input.numberOfCourts) {
        throw new BadRequestException(
          'courtIds must match numberOfCourts for SELECT_COURTS'
        );
      }
      if (!requested.every((id) => available.some((court) => court.id === id)))
        this.calendar.courtUnavailable();
      return requested;
    }
    if (available.length < input.numberOfCourts)
      this.calendar.courtUnavailable();
    return available.slice(0, input.numberOfCourts).map((court) => court.id);
  }

  private async findAvailableCourts(
    tx: Prisma.TransactionClient,
    venueId: string,
    startTime: Date,
    endTime: Date,
    ignoreRequestId?: string
  ) {
    return tx.venueCourt.findMany({
      where: {
        venueId,
        status: VenueCourtStatus.ACTIVE,
        blocks: {
          none: { startTime: { lt: endTime }, endTime: { gt: startTime } },
        },
        allocations: {
          none: {
            startTime: { lt: endTime },
            endTime: { gt: startTime },
            // Spelled with `requestId: null` because quote holds have none,
            // and a plain `not` would skip those rows in SQL.
            ...(ignoreRequestId
              ? {
                  AND: [
                    {
                      OR: [
                        { requestId: null },
                        { requestId: { not: ignoreRequestId } },
                      ],
                    },
                  ],
                }
              : {}),
            OR: [
              { status: VenueRentalAllocationStatus.CONFIRMED },
              { status: VenueRentalAllocationStatus.RESERVED },
              {
                status: VenueRentalAllocationStatus.HELD,
                expiresAt: { gt: new Date() },
              },
            ],
          },
        },
      },
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    });
  }

  private releaseExpiredVenueHolds(
    tx: Prisma.TransactionClient,
    venueId: string
  ) {
    return tx.venueRentalCourtAllocation.updateMany({
      where: {
        venueId,
        status: VenueRentalAllocationStatus.HELD,
        expiresAt: { lte: new Date() },
      },
      data: {
        status: VenueRentalAllocationStatus.RELEASED,
        releasedAt: new Date(),
      },
    });
  }

  private async assertOpenRange(
    tx: Prisma.TransactionClient,
    venueId: string,
    startTime: Date,
    endTime: Date,
    timezone: string
  ) {
    const validated = this.pricing.validateTimeRange(
      startTime,
      endTime,
      timezone
    );
    if (
      validated.startParts.minute % COURT_SLOT_MINUTES !== 0 ||
      validated.endParts.minute % COURT_SLOT_MINUTES !== 0
    ) {
      throw new BadRequestException(
        'Rental times must align to 30-minute slots'
      );
    }
    const period = await tx.venueOperatingPeriod.findFirst({
      where: {
        venueId,
        dayOfWeek: this.calendar.dayOfWeek(validated.startParts.dateKey),
        startMinute: { lte: validated.startParts.minute },
        endMinute: { gte: validated.endParts.minute },
      },
    });
    if (!period) {
      throw new ConflictException({
        code: 'OUTSIDE_OPERATING_HOURS',
        message: 'Rental time is outside venue operating hours',
      });
    }
  }
}
