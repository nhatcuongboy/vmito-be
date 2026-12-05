import { Injectable } from '@nestjs/common';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  VenueRentalAllocationStatus,
  VenueRentalEventType,
  VenueRentalProposalKind,
  VenueRentalProposalStatus,
  VenueRentalStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import { CreateRentalProposalDto } from '../dto/venue-rental.dto';
import { VenueCourtsService } from '../venue-courts.service';
import { readRentalSegments } from '../rental-segments';
import { VenueRentalPaymentsService } from '../venue-rental-payments.service';
import { VenueRentalCoreService } from './venue-rental-core.service';
import { VenueRentalRescheduleService } from './venue-rental-reschedule.service';
import { RentalWithVenue } from '../venue-rental.constants';

/** Counter-proposals between manager and requester, and settling reschedule proposals. */
@Injectable()
export class VenueRentalProposalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly courts: VenueCourtsService,
    private readonly payments: VenueRentalPaymentsService,
    private readonly core: VenueRentalCoreService,
    private readonly rescheduling: VenueRentalRescheduleService
  ) {}

  async propose(
    id: string,
    dto: CreateRentalProposalDto,
    userId: string,
    role: string
  ) {
    const source = await this.core.getRequest(id);
    await this.access.assertManager(source.venueId, userId, role);
    if (
      source.status !== VenueRentalStatus.PENDING &&
      source.status !== VenueRentalStatus.COUNTER_OFFERED
    )
      this.core.invalidTransition();
    const priced = await this.core.priceSchedule(
      source.venueId,
      dto,
      source.venue.courtSelectionEnabled
    );
    const { calculation } = priced;
    const expiresAt = new Date(
      Math.min(
        Date.now() + 24 * 60 * 60 * 1000,
        calculation.startTime.getTime()
      )
    );
    const proposal = await this.prisma.$transaction(async (tx) => {
      await tx.venueRentalProposal.updateMany({
        where: { requestId: id, status: VenueRentalProposalStatus.PENDING },
        data: {
          status: VenueRentalProposalStatus.SUPERSEDED,
          respondedAt: new Date(),
        },
      });
      const created = await tx.venueRentalProposal.create({
        data: {
          requestId: id,
          proposedById: userId,
          startTime: calculation.startTime,
          endTime: calculation.endTime,
          numberOfCourts: priced.numberOfCourts,
          customerType: dto.customerType,
          currency: calculation.currency,
          totalAmount: calculation.totalAmount,
          priceBookId: calculation.priceBookId,
          breakdown: {
            version: calculation.version,
            items: calculation.breakdown,
          } as unknown as Prisma.InputJsonValue,
          selectionMode: priced.selectionMode,
          requestedCourtIds: priced.courtIds,
          ...(priced.segments
            ? {
                segments: priced.segments as unknown as Prisma.InputJsonValue,
              }
            : {}),
          expiresAt,
        },
      });
      await tx.venueRentalRequest.update({
        where: { id },
        data: {
          status: VenueRentalStatus.COUNTER_OFFERED,
          reviewedByUserId: userId,
        },
      });
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.COUNTER_OFFERED,
        source.status,
        VenueRentalStatus.COUNTER_OFFERED,
        { proposalId: created.id }
      );
      return created;
    });
    await this.core.notifyRequester(
      source.requesterId,
      'Sân đề xuất lịch thuê mới',
      'Vui lòng xem và phản hồi đề xuất mới.',
      id,
      `proposal:${proposal.id}:created`,
      'rental_proposal_created'
    );
    return proposal;
  }

  async acceptProposal(id: string, proposalId: string, userId: string) {
    const source = await this.core.getRequest(id);
    if (source.requesterId !== userId)
      throw new ForbiddenException('Rental requester access required');
    const proposal = source.proposals.find((item) => item.id === proposalId);
    if (!proposal) throw new NotFoundException('Rental proposal not found');
    if (proposal.kind === VenueRentalProposalKind.RESCHEDULE) {
      return this.acceptReschedule(source, proposal, userId);
    }
    if (
      source.status !== VenueRentalStatus.COUNTER_OFFERED ||
      proposal.status !== VenueRentalProposalStatus.PENDING
    )
      this.core.invalidTransition();
    if (proposal.expiresAt <= new Date())
      throw this.core.conflict(
        'PROPOSAL_EXPIRED',
        'Rental proposal has expired'
      );

    await this.prisma.$transaction(async (tx) => {
      const acceptedAt = new Date();
      const snapshot = await this.payments.buildSnapshot(
        tx,
        source.venueId,
        proposal.totalAmount,
        proposal.startTime,
        acceptedAt
      );
      const targetStatus = snapshot.depositAmount
        ? VenueRentalStatus.AWAITING_DEPOSIT
        : VenueRentalStatus.CONFIRMED;
      // The original request's review hold gives way to the proposal.
      await this.courts.releaseRequestAllocations(tx, id);
      const segments = readRentalSegments(proposal.segments);
      let allocatedCourtIds: string[] = [];
      if (source.venue.courtSelectionEnabled) {
        allocatedCourtIds = await this.core.allocateSchedule(
          tx,
          {
            requestId: id,
            venueId: source.venueId,
            timezone: source.venue.timezone,
            status: snapshot.depositAmount
              ? VenueRentalAllocationStatus.RESERVED
              : VenueRentalAllocationStatus.CONFIRMED,
            expiresAt: snapshot.depositDueAt,
          },
          {
            startTime: proposal.startTime,
            endTime: proposal.endTime,
            numberOfCourts: proposal.numberOfCourts,
            selectionMode: proposal.selectionMode,
            courtIds: proposal.requestedCourtIds,
            segments,
          }
        );
      } else {
        await this.core.lockCapacity(tx, source.venueId, proposal.startTime);
        await this.core.assertCapacity(
          tx,
          source.venueId,
          proposal.startTime,
          proposal.endTime,
          proposal.numberOfCourts
        );
      }
      const changed = await tx.venueRentalProposal.updateMany({
        where: { id: proposalId, status: VenueRentalProposalStatus.PENDING },
        data: {
          status: VenueRentalProposalStatus.ACCEPTED,
          respondedAt: new Date(),
        },
      });
      if (!changed.count) this.core.invalidTransition();
      await tx.venueRentalRequest.update({
        where: { id },
        data: {
          status: targetStatus,
          confirmedStartTime: proposal.startTime,
          confirmedEndTime: proposal.endTime,
          confirmedNumberOfCourts: proposal.numberOfCourts,
          confirmedCustomerType: proposal.customerType,
          confirmedAmount: proposal.totalAmount,
          confirmedCurrency: proposal.currency,
          confirmedBreakdown: proposal.breakdown as Prisma.InputJsonValue,
          ...(segments
            ? { confirmedSegments: proposal.segments as Prisma.InputJsonValue }
            : {}),
          selectionMode: proposal.selectionMode,
          requestedCourtIds: allocatedCourtIds.length
            ? allocatedCourtIds
            : proposal.requestedCourtIds,
          confirmedAt:
            targetStatus === VenueRentalStatus.CONFIRMED ? acceptedAt : null,
          ...snapshot,
        },
      });
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.PROPOSAL_ACCEPTED,
        VenueRentalStatus.COUNTER_OFFERED,
        targetStatus,
        { proposalId }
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
    await this.core.notifyManagers(
      source.venueId,
      'Đề xuất thuê sân đã được chấp nhận',
      'Người thuê đã chấp nhận lịch đề xuất.',
      id,
      `proposal:${proposalId}:accepted`,
      'rental_proposal_accepted'
    );
    const acceptedRequest = await this.core.getRequest(id);
    if (acceptedRequest.status === VenueRentalStatus.AWAITING_DEPOSIT) {
      await this.core.notifyRequester(
        source.requesterId,
        'Lịch thuê sân đang chờ đặt cọc',
        'Vui lòng hoàn tất đặt cọc trước thời hạn để giữ sân.',
        id,
        `proposal:${proposalId}:awaiting-deposit`,
        'rental_proposal_awaiting_deposit'
      );
    }
    return acceptedRequest;
  }

  async declineProposal(id: string, proposalId: string, userId: string) {
    const source = await this.core.getRequest(id);
    if (source.requesterId !== userId)
      throw new ForbiddenException('Rental requester access required');
    const proposal = source.proposals.find((item) => item.id === proposalId);
    if (!proposal) throw new NotFoundException('Rental proposal not found');
    if (proposal.kind === VenueRentalProposalKind.RESCHEDULE) {
      return this.declineReschedule(source, proposal, userId);
    }
    if (
      source.status !== VenueRentalStatus.COUNTER_OFFERED ||
      proposal.status !== VenueRentalProposalStatus.PENDING
    )
      this.core.invalidTransition();
    await this.prisma.$transaction(async (tx) => {
      await tx.venueRentalProposal.update({
        where: { id: proposalId },
        data: {
          status: VenueRentalProposalStatus.DECLINED,
          respondedAt: new Date(),
        },
      });
      await tx.venueRentalRequest.update({
        where: { id },
        data: { status: VenueRentalStatus.PENDING },
      });
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.PROPOSAL_DECLINED,
        VenueRentalStatus.COUNTER_OFFERED,
        VenueRentalStatus.PENDING,
        { proposalId }
      );
    });
    await this.core.notifyManagers(
      source.venueId,
      'Đề xuất thuê sân bị từ chối',
      'Người thuê đã từ chối lịch đề xuất.',
      id,
      `proposal:${proposalId}:declined`,
      'rental_proposal_declined'
    );
    return this.core.getRequest(id);
  }

  private async acceptReschedule(
    source: RentalWithVenue,
    proposal: RentalWithVenue['proposals'][number],
    userId: string
  ) {
    if (
      source.status !== VenueRentalStatus.CONFIRMED ||
      proposal.status !== VenueRentalProposalStatus.PENDING ||
      proposal.expiresAt <= new Date()
    ) {
      this.core.invalidTransition();
    }
    const refund = await this.prisma.$transaction(async (tx) => {
      const changed = await tx.venueRentalProposal.updateMany({
        where: { id: proposal.id, status: VenueRentalProposalStatus.PENDING },
        data: {
          status: VenueRentalProposalStatus.ACCEPTED,
          respondedAt: new Date(),
        },
      });
      if (!changed.count) this.core.invalidTransition();
      return this.rescheduling.applySchedule(
        tx,
        source,
        {
          startTime: proposal.startTime,
          endTime: proposal.endTime,
          numberOfCourts: proposal.numberOfCourts,
          selectionMode: proposal.selectionMode,
          courtIds: proposal.requestedCourtIds,
          segments: readRentalSegments(proposal.segments),
          customerType: proposal.customerType,
          currency: proposal.currency,
          totalAmount: proposal.totalAmount,
          breakdown: proposal.breakdown as Prisma.InputJsonValue,
        },
        userId
      );
    });
    await this.core.notifyManagers(
      source.venueId,
      'Khách đã đồng ý dời lịch',
      'Lịch thuê sân đã được chuyển sang giờ mới.',
      source.id,
      `proposal:${proposal.id}:reschedule-accepted`,
      'rental_reschedule_accepted'
    );
    if (refund) await this.core.notifyRefundRequired(source.venueId, source.id);
    return this.core.getRequest(source.id);
  }

  private async declineReschedule(
    source: RentalWithVenue,
    proposal: RentalWithVenue['proposals'][number],
    userId: string
  ) {
    if (proposal.status !== VenueRentalProposalStatus.PENDING) {
      this.core.invalidTransition();
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.venueRentalProposal.update({
        where: { id: proposal.id },
        data: {
          status: VenueRentalProposalStatus.DECLINED,
          respondedAt: new Date(),
        },
      });
      await this.courts.releaseRequestHolds(tx, source.id);
      await this.core.createEvent(
        tx,
        source.id,
        userId,
        VenueRentalEventType.PROPOSAL_DECLINED,
        source.status,
        source.status,
        { proposalId: proposal.id }
      );
    });
    await this.core.notifyManagers(
      source.venueId,
      'Khách từ chối dời lịch',
      'Lịch thuê sân giữ nguyên như cũ.',
      source.id,
      `proposal:${proposal.id}:reschedule-declined`,
      'rental_reschedule_declined'
    );
    return this.core.getRequest(source.id);
  }
}
