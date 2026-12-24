import { Injectable } from '@nestjs/common';
import {
  VenueRentalAllocationStatus,
  VenueRentalEventType,
  VenueRentalStatus,
  VenueRentalTransactionPurpose,
  VenueRentalTransactionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RentalPaymentCoreService } from './rental-payment-core.service';
import { RentalRefundsService } from './rental-refunds.service';

/**
 * A deposit proof waiting for the venue. The customer has paid on time as far
 * as anyone knows, so the deadline stops counting until it is reviewed:
 * approving it confirms the booking, rejecting it lets the next sweep expire it.
 */
const HAS_DEPOSIT_PROOF = {
  purpose: VenueRentalTransactionPurpose.DEPOSIT,
  status: VenueRentalTransactionStatus.SUBMITTED,
};

/** Scheduled payment sweep: overdue deposits/balances and automatic cancellations. */
@Injectable()
export class RentalPaymentLifecycleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly core: RentalPaymentCoreService,
    private readonly refunds: RentalRefundsService
  ) {}

  async processLifecycle() {
    const now = new Date();
    const awaiting = await this.prisma.venueRentalRequest.findMany({
      where: {
        status: VenueRentalStatus.AWAITING_DEPOSIT,
        depositDueAt: { lte: now },
        transactions: { none: HAS_DEPOSIT_PROOF },
      },
      select: { id: true, requesterId: true, venueId: true },
      take: 100,
    });
    let expiredCount = 0;
    for (const request of awaiting) {
      const outcome = await this.prisma.$transaction(async (tx) => {
        await this.core.lockRequest(tx, request.id);
        const locked = await tx.venueRentalRequest.findUnique({
          where: { id: request.id },
        });
        if (!locked) return null;
        const updated = await tx.venueRentalRequest.updateMany({
          where: {
            id: request.id,
            status: VenueRentalStatus.AWAITING_DEPOSIT,
            depositDueAt: { lte: now },
            // A proof can land between the read above and this lock.
            transactions: { none: HAS_DEPOSIT_PROOF },
          },
          data: {
            status: VenueRentalStatus.CANCELLED,
            cancelledAt: now,
            cancellationReason: 'DEPOSIT_EXPIRED',
          },
        });
        if (!updated.count) return null;
        await tx.venueRentalCourtAllocation.updateMany({
          where: {
            requestId: request.id,
            status: VenueRentalAllocationStatus.RESERVED,
          },
          data: {
            status: VenueRentalAllocationStatus.RELEASED,
            releasedAt: now,
          },
        });
        await tx.venueRentalTransaction.updateMany({
          where: {
            requestId: request.id,
            status: {
              in: [
                VenueRentalTransactionStatus.PENDING,
                VenueRentalTransactionStatus.SUBMITTED,
              ],
            },
          },
          data: { status: VenueRentalTransactionStatus.EXPIRED },
        });
        const refund = await this.refunds.createRefundForCancellation(
          tx,
          locked,
          false,
          now,
          null
        );
        await this.core.createEvent(
          tx,
          request.id,
          null,
          VenueRentalEventType.DEPOSIT_EXPIRED
        );
        return { refund };
      });
      if (outcome) {
        expiredCount += 1;
        await this.core.notifyRequester(
          request.requesterId,
          'Yêu cầu thuê sân đã hết hạn đặt cọc',
          'Lịch giữ sân đã được giải phóng vì chưa đủ tiền cọc.',
          request.id,
          `request:${request.id}:deposit-expired`,
          'rental_deposit_expired'
        );
        if (outcome.refund) {
          await this.core.notifyManagers(
            request.venueId,
            'Có khoản hoàn tiền thuê sân cần xử lý',
            'Booking hết hạn đặt cọc có khoản tiền cần hoàn.',
            request.id,
            `request:${request.id}:deposit-expired-refund`,
            'rental_deposit_expired_refund'
          );
        }
      }
    }

    const reminderLimit = new Date(now.getTime() + 5 * 60_000);
    const reminders = await this.prisma.venueRentalRequest.findMany({
      where: {
        status: VenueRentalStatus.AWAITING_DEPOSIT,
        depositDueAt: { gt: now, lte: reminderLimit },
        depositReminderNotifiedAt: null,
        transactions: { none: HAS_DEPOSIT_PROOF },
      },
      select: { id: true, requesterId: true },
      take: 100,
    });
    for (const request of reminders) {
      const changed = await this.prisma.venueRentalRequest.updateMany({
        where: { id: request.id, depositReminderNotifiedAt: null },
        data: { depositReminderNotifiedAt: now },
      });
      if (changed.count) {
        await this.core.notifyRequester(
          request.requesterId,
          'Sắp hết hạn đặt cọc thuê sân',
          'Vui lòng hoàn tất đặt cọc trong 5 phút tới.',
          request.id,
          `request:${request.id}:deposit-reminder`,
          'rental_deposit_reminder'
        );
      }
    }

    const overdueCandidates = await this.prisma.venueRentalRequest.findMany({
      where: {
        status: VenueRentalStatus.CONFIRMED,
        balanceDueAt: { lte: now },
        balanceOverdueNotifiedAt: null,
        balanceAmount: { gt: 0 },
      },
      include: {
        transactions: {
          where: {
            purpose: VenueRentalTransactionPurpose.BALANCE,
            status: VenueRentalTransactionStatus.APPROVED,
          },
          select: { amount: true },
        },
      },
      take: 100,
    });
    let overdueCount = 0;
    for (const request of overdueCandidates) {
      const paid = request.transactions.reduce(
        (sum, item) => sum + item.amount,
        0
      );
      if (paid >= (request.balanceAmount || 0)) continue;
      const changed = await this.prisma.venueRentalRequest.updateMany({
        where: { id: request.id, balanceOverdueNotifiedAt: null },
        data: { balanceOverdueNotifiedAt: now },
      });
      if (!changed.count) continue;
      overdueCount += 1;
      await Promise.allSettled([
        this.core.notifyRequester(
          request.requesterId,
          'Thanh toán thuê sân đã quá hạn',
          'Vui lòng thanh toán phần còn lại cho lịch thuê sân.',
          request.id,
          `request:${request.id}:balance-overdue`,
          'rental_balance_overdue'
        ),
        this.core.notifyManagers(
          request.venueId,
          'Booking thuê sân quá hạn thanh toán',
          'Một booking đã quá hạn thanh toán phần còn lại.',
          request.id,
          `request:${request.id}:balance-overdue`,
          'rental_balance_overdue_manager'
        ),
      ]);
    }
    return {
      depositsExpired: expiredCount,
      depositReminders: reminders.length,
      balancesOverdue: overdueCount,
    };
  }
}
