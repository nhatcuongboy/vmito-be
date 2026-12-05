import { Injectable } from '@nestjs/common';
import {
  Prisma,
  VenueRentalEventType,
  VenueCustomerType,
  VenueRentalProposalKind,
  VenueRentalProposalStatus,
  VenueRentalSelectionMode,
  VenueRentalStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import { CreateRentalProposalDto } from '../dto/venue-rental.dto';
import { VenueCourtsService } from '../venue-courts.service';
import { VenueRentalPaymentsService } from '../venue-rental-payments.service';
import { VenueRentalCoreService } from './venue-rental-core.service';
import { RentalWithVenue } from '../venue-rental.constants';

/** Manager-initiated reschedules: holding, applying and withdrawing a new schedule. */
@Injectable()
export class VenueRentalRescheduleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly courts: VenueCourtsService,
    private readonly payments: VenueRentalPaymentsService,
    private readonly core: VenueRentalCoreService
  ) {}

  /**
   * Moves a confirmed booking. With a customer on the app it becomes a
   * proposal they answer, and the booking keeps its slot until then. A walk-in
   * has nobody to ask, so the manager's word settles it.
   */
  async reschedule(
    id: string,
    dto: CreateRentalProposalDto,
    userId: string,
    role: string
  ) {
    const source = await this.core.getRequest(id);
    await this.access.assertManager(source.venueId, userId, role);
    const currentStart = source.confirmedStartTime;
    if (source.status !== VenueRentalStatus.CONFIRMED || !currentStart) {
      this.core.invalidTransition();
    }
    if (currentStart <= new Date()) {
      throw this.core.conflict(
        'RENTAL_STARTED',
        'A started rental cannot be moved'
      );
    }
    const priced = await this.core.priceSchedule(
      source.venueId,
      dto,
      source.venue.courtSelectionEnabled
    );
    const { calculation } = priced;
    const schedule = {
      startTime: calculation.startTime,
      endTime: calculation.endTime,
      numberOfCourts: priced.numberOfCourts,
      selectionMode: priced.selectionMode,
      courtIds: priced.courtIds,
      segments: priced.segments,
      customerType: dto.customerType,
      currency: calculation.currency,
      totalAmount: calculation.totalAmount,
      breakdown: {
        version: calculation.version,
        items: calculation.breakdown,
      } as unknown as Prisma.InputJsonValue,
    };
    if (!source.requesterId) {
      const refund = await this.prisma.$transaction((tx) =>
        this.applySchedule(tx, source, schedule, userId)
      );
      if (refund) await this.core.notifyRefundRequired(source.venueId, id);
      return this.core.getRequest(id);
    }
    const expiresAt = new Date(
      Math.min(
        Date.now() + 24 * 60 * 60 * 1000,
        currentStart.getTime(),
        calculation.startTime.getTime()
      )
    );
    const proposal = await this.prisma.$transaction(async (tx) => {
      await this.supersedeProposals(tx, id);
      const courtIds = source.venue.courtSelectionEnabled
        ? await this.holdSchedule(tx, source, schedule, expiresAt)
        : schedule.courtIds;
      const created = await tx.venueRentalProposal.create({
        data: {
          requestId: id,
          proposedById: userId,
          kind: VenueRentalProposalKind.RESCHEDULE,
          startTime: schedule.startTime,
          endTime: schedule.endTime,
          numberOfCourts: schedule.numberOfCourts,
          customerType: schedule.customerType,
          currency: schedule.currency,
          totalAmount: schedule.totalAmount,
          priceBookId: calculation.priceBookId,
          breakdown: schedule.breakdown,
          selectionMode: source.venue.courtSelectionEnabled
            ? VenueRentalSelectionMode.SELECT_COURTS
            : schedule.selectionMode,
          requestedCourtIds: courtIds,
          ...(schedule.segments
            ? {
                segments: schedule.segments as unknown as Prisma.InputJsonValue,
              }
            : {}),
          expiresAt,
        },
      });
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.RESCHEDULE_PROPOSED,
        VenueRentalStatus.CONFIRMED,
        VenueRentalStatus.CONFIRMED,
        { proposalId: created.id }
      );
      return created;
    });
    await this.core.notifyRequester(
      source.requesterId,
      'Sân đề xuất dời lịch',
      'Vui lòng xem và phản hồi lịch mới. Lịch cũ được giữ tới khi bạn trả lời.',
      id,
      `proposal:${proposal.id}:reschedule`,
      'rental_reschedule_proposed'
    );
    return this.core.getRequest(id);
  }

  /** Takes back a move the customer has not answered. */
  async withdrawReschedule(id: string, userId: string, role: string) {
    const source = await this.core.getRequest(id);
    await this.access.assertManager(source.venueId, userId, role);
    const pending = source.proposals.find(
      (item) =>
        item.kind === VenueRentalProposalKind.RESCHEDULE &&
        item.status === VenueRentalProposalStatus.PENDING
    );
    if (!pending) this.core.invalidTransition();
    await this.prisma.$transaction((tx) => this.supersedeProposals(tx, id));
    await this.core.notifyRequester(
      source.requesterId,
      'Sân đã rút đề xuất dời lịch',
      'Lịch của bạn giữ nguyên như cũ.',
      id,
      `proposal:${pending.id}:reschedule-withdrawn`,
      'rental_reschedule_withdrawn'
    );
    return this.core.getRequest(id);
  }

  /** Ends any open proposal and the holds a pending move took. */
  private async supersedeProposals(tx: Prisma.TransactionClient, id: string) {
    await tx.venueRentalProposal.updateMany({
      where: { requestId: id, status: VenueRentalProposalStatus.PENDING },
      data: {
        status: VenueRentalProposalStatus.SUPERSEDED,
        respondedAt: new Date(),
      },
    });
    await this.courts.releaseRequestHolds(tx, id);
  }

  private async holdSchedule(
    tx: Prisma.TransactionClient,
    source: RentalWithVenue,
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
    },
    expiresAt: Date
  ) {
    const pieces = schedule.segments?.map((segment) => ({
      startTime: new Date(segment.startTime),
      endTime: new Date(segment.endTime),
      numberOfCourts: segment.courtIds.length,
      selectionMode: VenueRentalSelectionMode.SELECT_COURTS,
      courtIds: segment.courtIds,
    })) ?? [schedule];
    let held: string[] = [];
    for (const piece of pieces) {
      const courtIds = await this.courts.holdForReschedule(tx, {
        requestId: source.id,
        venueId: source.venueId,
        startTime: piece.startTime,
        endTime: piece.endTime,
        numberOfCourts: piece.numberOfCourts,
        selectionMode: piece.selectionMode,
        courtIds: piece.courtIds,
        timezone: source.venue.timezone,
        expiresAt,
      });
      held = [...new Set([...held, ...courtIds])];
    }
    return held;
  }

  /** Swaps a confirmed booking onto [schedule]; returns any refund it owes. */
  async applySchedule(
    tx: Prisma.TransactionClient,
    source: RentalWithVenue,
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
      customerType: VenueCustomerType;
      currency: string;
      totalAmount: number;
      breakdown: Prisma.InputJsonValue;
    },
    userId: string
  ) {
    await this.courts.releaseRequestAllocations(tx, source.id);
    let allocated: string[] = [];
    if (source.venue.courtSelectionEnabled) {
      allocated = await this.core.allocateSchedule(
        tx,
        {
          requestId: source.id,
          venueId: source.venueId,
          timezone: source.venue.timezone,
        },
        schedule
      );
    } else {
      await this.core.lockCapacity(tx, source.venueId, schedule.startTime);
      await this.core.assertCapacity(
        tx,
        source.venueId,
        schedule.startTime,
        schedule.endTime,
        schedule.numberOfCourts,
        source.id
      );
    }
    const settlement = await this.payments.settleReschedule(
      tx,
      source,
      schedule.totalAmount,
      schedule.startTime,
      userId
    );
    await tx.venueRentalRequest.update({
      where: { id: source.id },
      data: {
        confirmedStartTime: schedule.startTime,
        confirmedEndTime: schedule.endTime,
        confirmedNumberOfCourts: schedule.numberOfCourts,
        confirmedCustomerType: schedule.customerType,
        confirmedAmount: schedule.totalAmount,
        confirmedCurrency: schedule.currency,
        confirmedBreakdown: schedule.breakdown,
        confirmedSegments: schedule.segments
          ? (schedule.segments as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        selectionMode: schedule.selectionMode,
        requestedCourtIds: allocated.length ? allocated : schedule.courtIds,
        balanceOverdueNotifiedAt: null,
        ...settlement.money,
      },
    });
    await this.core.createEvent(
      tx,
      source.id,
      userId,
      VenueRentalEventType.RESCHEDULED,
      VenueRentalStatus.CONFIRMED,
      VenueRentalStatus.CONFIRMED,
      { from: source.confirmedStartTime?.toISOString() ?? null }
    );
    return settlement.refund;
  }
}
