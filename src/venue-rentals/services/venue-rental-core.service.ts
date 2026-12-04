import { Injectable } from '@nestjs/common';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  NotificationType,
  Prisma,
  VenueRentalAllocationStatus,
  VenueRentalEventType,
  VenueRentalSelectionMode,
  VenueRentalStatus,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { areRentalNotificationsMuted } from '../rental-notify-scope';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateRentalProposalDto } from '../dto/venue-rental.dto';
import { VenueCourtsService } from '../venue-courts.service';
import { VenuePricingService } from '../venue-pricing.service';
import { RENTAL_INCLUDE } from '../venue-rental.constants';

/** Shared rental building blocks: loading, events, notifications, capacity checks and schedule pricing/allocation. */
@Injectable()
export class VenueRentalCoreService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: VenuePricingService,
    private readonly notifications: NotificationsService,
    private readonly courts: VenueCourtsService
  ) {}

  async getRequest(id: string) {
    const request = await this.prisma.venueRentalRequest.findUnique({
      where: { id },
      include: RENTAL_INCLUDE,
    });
    if (!request) throw new NotFoundException('Venue rental request not found');
    return request;
  }

  createEvent(
    tx: Prisma.TransactionClient,
    requestId: string,
    actorId: string | null,
    type: VenueRentalEventType,
    fromStatus: VenueRentalStatus | null,
    toStatus: VenueRentalStatus | null,
    payload?: Prisma.InputJsonObject
  ) {
    return tx.venueRentalEvent.create({
      data: {
        requestId,
        actorId,
        type,
        fromStatus,
        toStatus,
        payload: payload || Prisma.JsonNull,
      },
    });
  }

  async notifyManagers(
    venueId: string,
    title: string,
    message: string,
    rentalRequestId: string,
    eventKey: string,
    action: string
  ) {
    if (areRentalNotificationsMuted()) return;
    const managers = await this.prisma.venueManager.findMany({
      where: { venueId },
      select: { userId: true },
    });
    await this.notifications.createManyForUsers(
      managers.map((manager) => manager.userId),
      NotificationType.VENUE_RENTAL,
      title,
      message,
      { rentalRequestId, venueId, manage: true, eventKey, action },
      eventKey
        ? {
            dedupeKey: (userId) => `venue-rental:${eventKey}:manager:${userId}`,
          }
        : undefined
    );
  }

  notifyRequester(
    userId: string | null,
    title: string,
    message: string,
    rentalRequestId: string,
    eventKey: string,
    action: string,
    extra: Record<string, string | undefined> = {}
  ) {
    if (!userId || areRentalNotificationsMuted()) return Promise.resolve(null);
    return this.notifications.createForUser(
      userId,
      NotificationType.VENUE_RENTAL,
      title,
      message,
      { rentalRequestId, eventKey, action, ...extra },
      eventKey
        ? {
            dedupeKey: `venue-rental:${eventKey}:requester:${userId}`,
            conflictMode: 'ONCE',
          }
        : undefined
    );
  }

  notifyRefundRequired(venueId: string, id: string) {
    return this.notifyManagers(
      venueId,
      'Có khoản hoàn tiền thuê sân cần xử lý',
      'Giá mới thấp hơn số tiền khách đã trả.',
      id,
      `request:${id}:refund-required:${Date.now()}`,
      'rental_refund_required'
    );
  }

  invalidTransition(): never {
    throw this.conflict(
      'INVALID_TRANSITION',
      'Rental request is not in a valid state for this action'
    );
  }

  conflict(code: string, message: string) {
    return new ConflictException({ code, message });
  }

  async lockCapacity(
    tx: Prisma.TransactionClient,
    venueId: string,
    startTime: Date
  ) {
    const venue = await tx.venue.findUnique({
      where: { id: venueId },
      select: { timezone: true },
    });
    if (!venue) throw new NotFoundException('Venue not found');
    const key = `${venueId}:${this.pricing.getLocalDateKey(startTime, venue.timezone)}`;
    await tx.$queryRawUnsafe(
      'SELECT pg_advisory_xact_lock(hashtext($1))::text AS lock_result',
      key
    );
  }

  async assertCapacity(
    tx: Prisma.TransactionClient,
    venueId: string,
    startTime: Date,
    endTime: Date,
    requestedCourts: number,
    ignoreRequestId?: string
  ) {
    const venue = await tx.venue.findUnique({
      where: { id: venueId },
      select: { numberOfCourts: true },
    });
    const rentals = await tx.venueRentalRequest.findMany({
      where: {
        venueId,
        ...(ignoreRequestId ? { id: { not: ignoreRequestId } } : {}),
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
    const maxReserved = this.maxConcurrentCourts(
      rentals,
      startTime,
      endTime,
      requestedCourts
    );
    if (!venue?.numberOfCourts || maxReserved > venue.numberOfCourts) {
      throw this.conflict(
        'CAPACITY_UNAVAILABLE',
        'Not enough courts are available for this time range'
      );
    }
  }

  maxConcurrentCourts(
    rentals: Array<{
      confirmedStartTime: Date | null;
      confirmedEndTime: Date | null;
      confirmedNumberOfCourts: number | null;
    }>,
    rangeStart: Date,
    rangeEnd: Date,
    prospectiveCourts = 0
  ) {
    const points: Array<{ time: number; delta: number }> = [];
    for (const rental of rentals) {
      if (
        !rental.confirmedStartTime ||
        !rental.confirmedEndTime ||
        !rental.confirmedNumberOfCourts
      )
        continue;
      points.push({
        time: Math.max(
          rangeStart.getTime(),
          rental.confirmedStartTime.getTime()
        ),
        delta: rental.confirmedNumberOfCourts,
      });
      points.push({
        time: Math.min(rangeEnd.getTime(), rental.confirmedEndTime.getTime()),
        delta: -rental.confirmedNumberOfCourts,
      });
    }
    if (prospectiveCourts) {
      points.push({ time: rangeStart.getTime(), delta: prospectiveCourts });
      points.push({ time: rangeEnd.getTime(), delta: -prospectiveCourts });
    }
    points.sort((a, b) => a.time - b.time || a.delta - b.delta);
    let current = 0;
    let maximum = 0;
    for (const point of points) {
      current += point.delta;
      maximum = Math.max(maximum, current);
    }
    return maximum;
  }

  /** Books a schedule's courts: one row per court × time piece. */
  async allocateSchedule(
    tx: Prisma.TransactionClient,
    target: {
      requestId: string;
      venueId: string;
      timezone: string;
      status?: VenueRentalAllocationStatus;
      expiresAt?: Date | null;
    },
    schedule: {
      startTime: Date;
      endTime: Date;
      numberOfCourts: number;
      selectionMode: VenueRentalSelectionMode;
      courtIds: string[];
      segments: Array<{
        startTime: string;
        endTime: string;
        courtIds: string[];
      }> | null;
    }
  ) {
    const pieces = schedule.segments?.map((segment) => ({
      startTime: new Date(segment.startTime),
      endTime: new Date(segment.endTime),
      numberOfCourts: segment.courtIds.length,
      selectionMode: VenueRentalSelectionMode.SELECT_COURTS,
      courtIds: segment.courtIds,
    })) ?? [schedule];
    let allocated: string[] = [];
    for (const piece of pieces) {
      const courtIds = await this.courts.allocateRequest(tx, {
        ...target,
        startTime: piece.startTime,
        endTime: piece.endTime,
        numberOfCourts: piece.numberOfCourts,
        selectionMode: piece.selectionMode,
        courtIds: piece.courtIds,
      });
      allocated = [...new Set([...allocated, ...courtIds])];
    }
    return allocated;
  }

  /** Prices a manager's schedule, single-range or multi-segment. */
  async priceSchedule(
    venueId: string,
    dto: CreateRentalProposalDto,
    courtSelectionEnabled: boolean
  ) {
    if (dto.segments?.length) {
      if (!courtSelectionEnabled) {
        throw new BadRequestException({
          code: 'SEGMENTS_UNSUPPORTED',
          message: 'Multi-segment rentals need court selection to be enabled',
        });
      }
      const calculation = await this.pricing.calculateSegments(venueId, {
        segments: dto.segments,
        customerType: dto.customerType,
        requireFuture: true,
      });
      return {
        calculation,
        numberOfCourts: calculation.courtIds.length,
        selectionMode: VenueRentalSelectionMode.SELECT_COURTS,
        courtIds: calculation.courtIds,
        segments: await this.labelSegments(
          venueId,
          calculation.courtIds,
          calculation.segments
        ),
      };
    }
    const calculation = await this.pricing.calculate(venueId, {
      ...dto,
      requireFuture: true,
    });
    return {
      calculation,
      numberOfCourts: dto.numberOfCourts,
      selectionMode: dto.selectionMode || VenueRentalSelectionMode.AUTO_ASSIGN,
      courtIds: dto.courtIds || [],
      segments: null,
    };
  }

  /**
   * Court labels travel with each segment so a pending request can show
   * "Sân 1 · 17:00–18:30" before any allocation exists.
   */
  async labelSegments<T extends { courtIds: string[] }>(
    venueId: string,
    courtIds: string[],
    segments: T[]
  ) {
    const courts = await this.prisma.venueCourt.findMany({
      where: { venueId, id: { in: courtIds } },
      select: { id: true, name: true, code: true },
    });
    return segments.map((segment) => ({
      ...segment,
      courts: segment.courtIds
        .map((courtId) => courts.find((court) => court.id === courtId))
        .filter((court) => court !== undefined),
    }));
  }

  async assertSessionLink(
    client: Prisma.TransactionClient | PrismaService,
    sessionId: string,
    userId: string,
    venueId: string,
    startTime: Date,
    endTime: Date
  ) {
    const session = await client.session.findUnique({
      where: { id: sessionId },
      select: { hostId: true, venueId: true, startTime: true, endTime: true },
    });
    if (!session || session.hostId !== userId)
      throw new ForbiddenException(
        'Only the session host can link this session'
      );
    if (
      session.venueId !== venueId ||
      !session.startTime ||
      !session.endTime ||
      session.startTime < startTime ||
      session.endTime > endTime
    ) {
      throw new BadRequestException(
        'Session must use the same venue and fit within the rental time'
      );
    }
  }
}
