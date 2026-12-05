import { Injectable } from '@nestjs/common';
import {
  VenueRentalEventType,
  VenueRentalProposalKind,
  VenueRentalSeriesStatus,
  VenueRentalProposalStatus,
  VenueRentalStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueCourtsService } from '../venue-courts.service';
import { VenueRentalCoreService } from './venue-rental-core.service';
import {
  PENDING_HOLD_HOURS,
  REQUEST_EXPIRED_REASON,
} from '../venue-rental.constants';

/** Scheduled lifecycle sweep: expiring stale requests and upcoming reminders. */
@Injectable()
export class VenueRentalLifecycleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly courts: VenueCourtsService,
    private readonly core: VenueRentalCoreService
  ) {}

  async processLifecycle() {
    const now = new Date();
    const releasedHolds = await this.courts.releaseExpiredHolds();
    const expired = await this.prisma.venueRentalProposal.findMany({
      where: {
        status: VenueRentalProposalStatus.PENDING,
        expiresAt: { lte: now },
      },
      include: {
        request: {
          select: { id: true, requesterId: true, status: true, venueId: true },
        },
      },
      take: 100,
    });
    for (const proposal of expired) {
      const changed = await this.prisma.$transaction(async (tx) => {
        const changed = await tx.venueRentalProposal.updateMany({
          where: { id: proposal.id, status: VenueRentalProposalStatus.PENDING },
          data: { status: VenueRentalProposalStatus.EXPIRED, respondedAt: now },
        });
        if (!changed.count) return false;
        if (proposal.request.status === VenueRentalStatus.COUNTER_OFFERED) {
          await tx.venueRentalRequest.update({
            where: { id: proposal.request.id },
            data: { status: VenueRentalStatus.PENDING },
          });
          await this.core.createEvent(
            tx,
            proposal.request.id,
            null,
            VenueRentalEventType.PROPOSAL_EXPIRED,
            VenueRentalStatus.COUNTER_OFFERED,
            VenueRentalStatus.PENDING,
            { proposalId: proposal.id }
          );
        }
        if (proposal.kind === VenueRentalProposalKind.RESCHEDULE) {
          await this.courts.releaseRequestHolds(tx, proposal.request.id);
        }
        return true;
      });
      if (!changed) continue;
      if (proposal.kind === VenueRentalProposalKind.RESCHEDULE) {
        await this.core.notifyManagers(
          proposal.request.venueId,
          'Đề xuất dời lịch đã hết hạn',
          'Khách chưa phản hồi nên lịch cũ được giữ nguyên.',
          proposal.request.id,
          `proposal:${proposal.id}:reschedule-expired`,
          'rental_reschedule_expired'
        );
      }
      await this.core.notifyRequester(
        proposal.request.requesterId,
        'Đề xuất thuê sân đã hết hạn',
        'Bạn có thể chờ quản lý gửi đề xuất mới.',
        proposal.request.id,
        `proposal:${proposal.id}:expired`,
        'rental_proposal_expired'
      );
    }

    const lapsed = await this.expireStaleRequests(now);
    const reminded = await this.remindUpcoming(now);

    const completed = await this.prisma.venueRentalRequest.findMany({
      where: {
        status: VenueRentalStatus.CONFIRMED,
        confirmedEndTime: { lte: now },
      },
      select: { id: true },
      take: 100,
    });
    for (const request of completed) {
      await this.prisma.$transaction(async (tx) => {
        const changed = await tx.venueRentalRequest.updateMany({
          where: { id: request.id, status: VenueRentalStatus.CONFIRMED },
          data: { status: VenueRentalStatus.COMPLETED, completedAt: now },
        });
        if (changed.count) {
          await this.core.createEvent(
            tx,
            request.id,
            null,
            VenueRentalEventType.COMPLETED,
            VenueRentalStatus.CONFIRMED,
            VenueRentalStatus.COMPLETED
          );
        }
      });
    }
    return {
      expired: expired.length,
      lapsed,
      reminded,
      completed: completed.length,
      releasedHolds: releasedHolds.count,
    };
  }

  /**
   * Requests the venue never answered. Without this they sit in the manager's
   * inbox forever and the player is never told: past the review window, or
   * once the slot has started, whichever comes first. `updatedAt` restarts
   * the window after a proposal is declined or lapses, and COUNTER_OFFERED
   * is left to its proposal's own expiry, which drops it back to PENDING.
   */
  private async expireStaleRequests(now: Date) {
    const cutoff = new Date(
      now.getTime() - PENDING_HOLD_HOURS * 60 * 60 * 1000
    );
    const stale = await this.prisma.venueRentalRequest.findMany({
      where: {
        status: VenueRentalStatus.PENDING,
        OR: [
          { updatedAt: { lte: cutoff } },
          { quote: { startTime: { lte: now } } },
        ],
      },
      select: { id: true, venueId: true, requesterId: true, seriesId: true },
      take: 100,
    });
    let lapsed = 0;
    for (const request of stale) {
      const changed = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.venueRentalRequest.updateMany({
          where: { id: request.id, status: VenueRentalStatus.PENDING },
          data: {
            status: VenueRentalStatus.CANCELLED,
            cancellationReason: REQUEST_EXPIRED_REASON,
            cancelledAt: now,
          },
        });
        if (!updated.count) return false;
        await this.courts.releaseRequestAllocations(tx, request.id);
        await this.core.createEvent(
          tx,
          request.id,
          null,
          VenueRentalEventType.CANCELLED,
          VenueRentalStatus.PENDING,
          VenueRentalStatus.CANCELLED,
          { reason: REQUEST_EXPIRED_REASON }
        );
        return true;
      });
      if (!changed) continue;
      lapsed += 1;
      if (request.seriesId) {
        await this.prisma.venueRentalSeries.updateMany({
          where: {
            id: request.seriesId,
            status: VenueRentalSeriesStatus.PENDING,
            requests: { none: { status: VenueRentalStatus.PENDING } },
          },
          data: { status: VenueRentalSeriesStatus.CANCELLED },
        });
      }
      await this.core.notifyRequester(
        request.requesterId,
        'Yêu cầu thuê sân đã hết hạn',
        'Sân chưa phản hồi kịp nên yêu cầu đã được huỷ. Bạn có thể đặt lại.',
        request.id,
        `request:${request.id}:expired`,
        'rental_request_expired'
      );
      await this.core.notifyManagers(
        request.venueId,
        'Yêu cầu thuê sân đã tự huỷ',
        'Một yêu cầu thuê sân quá hạn phản hồi đã được huỷ.',
        request.id,
        `request:${request.id}:expired`,
        'rental_request_expired_manager'
      );
    }
    return lapsed;
  }

  /** One reminder per booking, shortly before it starts. */
  private async remindUpcoming(now: Date) {
    const from = new Date(now.getTime() + 115 * 60 * 1000);
    const to = new Date(now.getTime() + 120 * 60 * 1000);
    const upcoming = await this.prisma.venueRentalRequest.findMany({
      where: {
        status: VenueRentalStatus.CONFIRMED,
        confirmedStartTime: { gt: from, lte: to },
      },
      select: {
        id: true,
        requesterId: true,
        confirmedStartTime: true,
        venue: { select: { name: true, timezone: true } },
      },
      take: 200,
    });
    for (const request of upcoming) {
      const startTime = new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: request.venue.timezone,
      }).format(request.confirmedStartTime!);
      await this.core.notifyRequester(
        request.requesterId,
        'Sắp đến giờ chơi',
        `Bạn có lịch thuê sân "${request.venue.name}" lúc ${startTime}.`,
        request.id,
        `request:${request.id}:starts-soon`,
        'rental_starts_soon',
        { venueName: request.venue.name, startTime }
      );
    }
    return upcoming.length;
  }
}
