import { Injectable } from '@nestjs/common';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  Prisma,
  VenueRentalAllocationStatus,
  VenueRentalEventType,
  VenueRentalProposalStatus,
  VenueRentalSelectionMode,
  VenueRentalStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import { VenueCourtsService } from '../venue-courts.service';
import { readRentalSegments } from '../rental-segments';
import { VenueRentalPaymentsService } from '../venue-rental-payments.service';
import { VenueRentalCoreService } from './venue-rental-core.service';
import { RentalWithVenue } from '../venue-rental.constants';

/** Manager decisions on a rental: approve, reject, cancel, no-show and session linking. */
@Injectable()
export class VenueRentalReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly courts: VenueCourtsService,
    private readonly payments: VenueRentalPaymentsService,
    private readonly core: VenueRentalCoreService
  ) {}

  async approve(id: string, userId: string, role: string) {
    const source = await this.core.getRequest(id);
    await this.access.assertManager(source.venueId, userId, role);
    if (source.status !== VenueRentalStatus.PENDING)
      this.core.invalidTransition();
    const quote = source.quote;
    if (!quote) throw new BadRequestException('Online request has no quote');
    if (quote.startTime <= new Date())
      throw new BadRequestException('Rental startTime has passed');

    await this.prisma.$transaction(async (tx) => {
      const acceptedAt = new Date();
      const snapshot = await this.payments.buildSnapshot(
        tx,
        source.venueId,
        quote.totalAmount,
        quote.startTime,
        acceptedAt
      );
      const targetStatus = snapshot.depositAmount
        ? VenueRentalStatus.AWAITING_DEPOSIT
        : VenueRentalStatus.CONFIRMED;
      let allocatedCourtIds: string[] = [];
      // The review hold becomes the real allocation below.
      await this.courts.releaseRequestAllocations(tx, id);
      const segments = readRentalSegments(quote.segments);
      const allocationStatus = snapshot.depositAmount
        ? VenueRentalAllocationStatus.RESERVED
        : VenueRentalAllocationStatus.CONFIRMED;
      if (segments) {
        // The quote only priced segments on court-selection venues; book each
        // court × time piece as its own allocation rows.
        for (const segment of segments) {
          const courtIds = await this.courts.allocateRequest(tx, {
            requestId: id,
            venueId: source.venueId,
            startTime: new Date(segment.startTime),
            endTime: new Date(segment.endTime),
            numberOfCourts: segment.courtIds.length,
            selectionMode: VenueRentalSelectionMode.SELECT_COURTS,
            courtIds: segment.courtIds,
            timezone: source.venue.timezone,
            status: allocationStatus,
            expiresAt: snapshot.depositDueAt,
          });
          allocatedCourtIds = [...new Set([...allocatedCourtIds, ...courtIds])];
        }
      } else if (source.venue.courtSelectionEnabled) {
        allocatedCourtIds = await this.courts.allocateRequest(tx, {
          requestId: id,
          venueId: source.venueId,
          startTime: quote.startTime,
          endTime: quote.endTime,
          numberOfCourts: quote.numberOfCourts,
          selectionMode: source.selectionMode,
          courtIds: source.requestedCourtIds,
          timezone: source.venue.timezone,
          status: allocationStatus,
          expiresAt: snapshot.depositDueAt,
        });
      } else {
        await this.core.lockCapacity(tx, source.venueId, quote.startTime);
        await this.core.assertCapacity(
          tx,
          source.venueId,
          quote.startTime,
          quote.endTime,
          quote.numberOfCourts
        );
      }
      const updated = await tx.venueRentalRequest.updateMany({
        where: { id, status: VenueRentalStatus.PENDING },
        data: {
          status: targetStatus,
          reviewedByUserId: userId,
          confirmedStartTime: quote.startTime,
          confirmedEndTime: quote.endTime,
          confirmedNumberOfCourts: quote.numberOfCourts,
          confirmedCustomerType: quote.customerType,
          confirmedAmount: quote.totalAmount,
          confirmedCurrency: quote.currency,
          confirmedBreakdown: quote.breakdown as Prisma.InputJsonValue,
          ...(segments
            ? { confirmedSegments: quote.segments as Prisma.InputJsonValue }
            : {}),
          requestedCourtIds: allocatedCourtIds.length
            ? allocatedCourtIds
            : source.requestedCourtIds,
          confirmedAt:
            targetStatus === VenueRentalStatus.CONFIRMED ? acceptedAt : null,
          ...snapshot,
        },
      });
      if (!updated.count) this.core.invalidTransition();
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.APPROVED,
        VenueRentalStatus.PENDING,
        targetStatus
      );
      if (allocatedCourtIds.length) {
        await this.core.createEvent(
          tx,
          id,
          userId,
          VenueRentalEventType.COURTS_ALLOCATED,
          targetStatus,
          targetStatus,
          { courtIds: allocatedCourtIds }
        );
      }
    });
    const approvedRequest = await this.core.getRequest(id);
    await this.core.notifyRequester(
      source.requesterId,
      approvedRequest.status === VenueRentalStatus.AWAITING_DEPOSIT
        ? 'Yêu cầu thuê sân đang chờ đặt cọc'
        : 'Yêu cầu thuê sân đã được xác nhận',
      approvedRequest.status === VenueRentalStatus.AWAITING_DEPOSIT
        ? 'Vui lòng hoàn tất đặt cọc trước thời hạn để giữ sân.'
        : 'Sân đã xác nhận lịch thuê của bạn.',
      id,
      `request:${id}:approved`,
      approvedRequest.status === VenueRentalStatus.AWAITING_DEPOSIT
        ? 'rental_awaiting_deposit'
        : 'rental_confirmed'
    );
    return approvedRequest;
  }

  async reject(
    id: string,
    reason: string | undefined,
    userId: string,
    role: string
  ) {
    if (!reason?.trim())
      throw new BadRequestException('Rejection reason is required');
    const source = await this.core.getRequest(id);
    await this.access.assertManager(source.venueId, userId, role);
    if (
      source.status !== VenueRentalStatus.PENDING &&
      source.status !== VenueRentalStatus.COUNTER_OFFERED
    )
      this.core.invalidTransition();
    await this.prisma.$transaction(async (tx) => {
      await this.courts.releaseRequestAllocations(tx, id);
      await tx.venueRentalProposal.updateMany({
        where: { requestId: id, status: VenueRentalProposalStatus.PENDING },
        data: {
          status: VenueRentalProposalStatus.SUPERSEDED,
          respondedAt: new Date(),
        },
      });
      await tx.venueRentalRequest.update({
        where: { id },
        data: {
          status: VenueRentalStatus.REJECTED,
          rejectionReason: reason.trim(),
          reviewedByUserId: userId,
          rejectedAt: new Date(),
        },
      });
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.REJECTED,
        source.status,
        VenueRentalStatus.REJECTED,
        { reason: reason.trim() }
      );
    });
    await this.core.notifyRequester(
      source.requesterId,
      'Yêu cầu thuê sân bị từ chối',
      reason.trim(),
      id,
      `request:${id}:rejected`,
      'rental_rejected',
      { reason: reason.trim() }
    );
    return this.core.getRequest(id);
  }

  /** Records that the customer never came. Money and status stay as they are. */
  async markNoShow(id: string, userId: string, role: string) {
    const source = await this.core.getRequest(id);
    await this.access.assertManager(source.venueId, userId, role);
    if (
      source.status !== VenueRentalStatus.CONFIRMED &&
      source.status !== VenueRentalStatus.COMPLETED
    ) {
      this.core.invalidTransition();
    }
    if (!source.confirmedStartTime || source.confirmedStartTime > new Date()) {
      throw this.core.conflict(
        'RENTAL_NOT_STARTED',
        'A rental cannot be a no-show before it starts'
      );
    }
    return this.setNoShow(source, new Date(), userId);
  }

  async clearNoShow(id: string, userId: string, role: string) {
    const source = await this.core.getRequest(id);
    await this.access.assertManager(source.venueId, userId, role);
    return this.setNoShow(source, null, userId);
  }

  private async setNoShow(
    source: RentalWithVenue,
    at: Date | null,
    userId: string
  ) {
    await this.prisma.$transaction(async (tx) => {
      await tx.venueRentalRequest.update({
        where: { id: source.id },
        data: { noShowAt: at, noShowMarkedById: at ? userId : null },
      });
      await this.core.createEvent(
        tx,
        source.id,
        userId,
        at
          ? VenueRentalEventType.NO_SHOW_MARKED
          : VenueRentalEventType.NO_SHOW_CLEARED,
        source.status,
        source.status
      );
    });
    return this.core.getRequest(source.id);
  }

  async cancel(
    id: string,
    reason: string | undefined,
    userId: string,
    role: string
  ) {
    const source = await this.core.getRequest(id);
    const isRequester = source.requesterId === userId;
    if (!isRequester)
      await this.access.assertManager(source.venueId, userId, role);
    if (
      source.status === VenueRentalStatus.REJECTED ||
      source.status === VenueRentalStatus.CANCELLED ||
      source.status === VenueRentalStatus.COMPLETED
    )
      this.core.invalidTransition();
    if (!isRequester && !reason?.trim())
      throw new BadRequestException(
        'Cancellation reason is required for venue managers'
      );
    const startTime = source.confirmedStartTime || source.quote?.startTime;
    if (!startTime)
      throw new BadRequestException('Rental does not have a scheduled time');
    if (startTime <= new Date())
      throw new BadRequestException('A started rental cannot be cancelled');
    const cancelledAt = new Date();
    const refund = await this.prisma.$transaction(async (tx) => {
      await tx.venueRentalProposal.updateMany({
        where: { requestId: id, status: VenueRentalProposalStatus.PENDING },
        data: {
          status: VenueRentalProposalStatus.SUPERSEDED,
          respondedAt: new Date(),
        },
      });
      await tx.venueRentalRequest.update({
        where: { id },
        data: {
          status: VenueRentalStatus.CANCELLED,
          cancelledByUserId: userId,
          cancellationReason: reason?.trim() || null,
          cancelledAt,
        },
      });
      // Confirmed bookings and pending-review holds alike.
      await this.courts.releaseRequestAllocations(tx, id);
      const pendingRefund = await this.payments.createRefundForCancellation(
        tx,
        source,
        isRequester,
        cancelledAt,
        userId
      );
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.CANCELLED,
        source.status,
        VenueRentalStatus.CANCELLED,
        reason ? { reason: reason.trim() } : undefined
      );
      return pendingRefund;
    });
    if (refund) {
      await this.core.notifyManagers(
        source.venueId,
        'Có khoản hoàn tiền thuê sân cần xử lý',
        'Booking đã hủy có khoản hoàn tiền đang chờ xử lý.',
        id,
        `request:${id}:refund-required`,
        'rental_refund_required'
      );
    }
    if (isRequester) {
      await this.core.notifyManagers(
        source.venueId,
        'Yêu cầu thuê sân đã bị hủy',
        'Người thuê đã hủy yêu cầu.',
        id,
        `request:${id}:cancelled-by-requester`,
        'rental_cancelled_by_requester'
      );
    } else {
      await this.core.notifyRequester(
        source.requesterId,
        'Lịch thuê sân đã bị hủy',
        reason?.trim() || 'Quản lý sân đã hủy lịch thuê.',
        id,
        `request:${id}:cancelled-by-manager`,
        'rental_cancelled_by_manager',
        { reason: reason?.trim() || undefined }
      );
    }
    return this.core.getRequest(id);
  }

  async linkSession(id: string, sessionId: string, userId: string) {
    const source = await this.core.getRequest(id);
    if (source.requesterId !== userId)
      throw new ForbiddenException('Rental requester access required');
    if (
      source.status !== VenueRentalStatus.CONFIRMED ||
      !source.confirmedStartTime ||
      !source.confirmedEndTime
    )
      this.core.invalidTransition();
    await this.core.assertSessionLink(
      this.prisma,
      sessionId,
      userId,
      source.venueId,
      source.confirmedStartTime,
      source.confirmedEndTime
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.venueRentalRequest.update({
        where: { id },
        data: { sessionId },
      });
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.SESSION_LINKED,
        source.status,
        source.status,
        { sessionId }
      );
    });
    return this.core.getRequest(id);
  }
}
