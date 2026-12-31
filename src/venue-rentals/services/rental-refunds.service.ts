import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  VenueRentalEventType,
  VenueRentalTransactionDirection,
  VenueRentalTransactionPurpose,
  VenueRentalTransactionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import { CompleteRentalRefundDto } from '../dto/venue-rental-payment.dto';
import { RentalPaymentCoreService } from './rental-payment-core.service';
import {
  DEFAULT_SETTINGS,
  calculateRentalRefund,
} from '../rental-payment-policy';

/** Refunds: completing them and creating them on cancellation or reschedule. */
@Injectable()
export class RentalRefundsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly core: RentalPaymentCoreService
  ) {}

  async completeRefund(
    id: string,
    refundId: string,
    dto: CompleteRentalRefundDto,
    userId: string,
    role: string
  ) {
    if (!dto.notes?.trim() && !dto.proofUrl?.trim()) {
      throw new BadRequestException(
        'A refund note or proof URL is required to complete a refund'
      );
    }
    const request = await this.core.getRequest(id);
    await this.access.assertManager(request.venueId, userId, role);
    const refund = await this.prisma.$transaction(async (tx) => {
      await this.core.lockRequest(tx, id);
      const existing = await tx.venueRentalTransaction.findFirst({
        where: {
          id: refundId,
          requestId: id,
          purpose: VenueRentalTransactionPurpose.REFUND,
          direction: VenueRentalTransactionDirection.OUT,
        },
      });
      if (!existing) throw new NotFoundException('Refund not found');
      const changed = await tx.venueRentalTransaction.updateMany({
        where: { id: refundId, status: VenueRentalTransactionStatus.PENDING },
        data: {
          method: dto.method,
          status: VenueRentalTransactionStatus.APPROVED,
          notes: dto.notes?.trim() || null,
          proofUrl: dto.proofUrl?.trim() || null,
          proofPublicId: dto.proofPublicId?.trim() || null,
          processedByUserId: userId,
          approvedAt: new Date(),
        },
      });
      if (!changed.count) {
        throw this.core.conflict(
          'REFUND_ALREADY_COMPLETED',
          'Refund has already been completed'
        );
      }
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.REFUND_COMPLETED,
        { refundId, amount: existing.amount }
      );
      return tx.venueRentalTransaction.findUniqueOrThrow({
        where: { id: refundId },
      });
    });
    this.core.logPayment('refund_completed', refund);
    await this.core.notifyRequester(
      request.requesterId,
      'Hoàn tiền thuê sân đã hoàn tất',
      'Quản lý sân đã xác nhận hoàn tiền cho bạn.',
      id,
      `refund:${refundId}:completed`,
      'rental_refund_completed'
    );
    return refund;
  }

  /**
   * Re-prices a booking that moved. A dearer slot simply raises what is left
   * to pay; a cheaper one below what was paid owes the difference back. The
   * deposit stays as paid, and the terms snapshot is untouched: the customer
   * agreed to those terms when they booked.
   */
  async settleReschedule(
    tx: Prisma.TransactionClient,
    request: {
      id: string;
      confirmedCurrency: string | null;
      depositAmount: number | null;
      paymentBalanceDueHours: number | null;
    },
    totalAmount: number,
    startTime: Date,
    actorId: string
  ) {
    const overpaid = (await this.core.netPaid(tx, request.id)) - totalAmount;
    const refund =
      overpaid > 0
        ? await tx.venueRentalTransaction.create({
            data: {
              requestId: request.id,
              purpose: VenueRentalTransactionPurpose.REFUND,
              direction: VenueRentalTransactionDirection.OUT,
              status: VenueRentalTransactionStatus.PENDING,
              amount: overpaid,
              currency: request.confirmedCurrency || 'VND',
              submittedByUserId: actorId,
              isAdjustment: true,
            },
          })
        : null;
    if (refund) {
      await this.core.createEvent(
        tx,
        request.id,
        actorId,
        VenueRentalEventType.REFUND_REQUIRED,
        { refundId: refund.id, amount: overpaid }
      );
    }
    const depositAmount = Math.min(request.depositAmount || 0, totalAmount);
    const dueHours =
      request.paymentBalanceDueHours ?? DEFAULT_SETTINGS.balanceDueHours;
    const now = new Date();
    const candidate = new Date(startTime.getTime() - dueHours * 3_600_000);
    return {
      refund,
      money: {
        depositAmount,
        balanceAmount: totalAmount - depositAmount,
        balanceDueAt: candidate > now ? candidate : now,
      },
    };
  }

  /**
   * Owes the customer their share of what they paid on a cancelled booking.
   * Runs again when a proof is approved after the cancellation, so it only
   * records what earlier refunds do not cover yet.
   */
  async createRefundForCancellation(
    tx: Prisma.TransactionClient,
    request: {
      id: string;
      confirmedStartTime: Date | null;
      confirmedCurrency: string | null;
      paymentRefundCutoffHours: number | null;
      paymentRefundBeforePercent: number | null;
      paymentRefundAfterPercent: number | null;
    },
    isRequesterCancellation: boolean,
    cancelledAt: Date,
    actorId: string | null
  ) {
    if (!request.confirmedStartTime) return null;
    const paid = await this.core.netPaid(tx, request.id);
    const amount = calculateRentalRefund(
      paid,
      isRequesterCancellation,
      request.confirmedStartTime,
      cancelledAt,
      request.paymentRefundCutoffHours ?? DEFAULT_SETTINGS.refundCutoffHours,
      request.paymentRefundBeforePercent ??
        DEFAULT_SETTINGS.refundBeforePercent,
      request.paymentRefundAfterPercent ?? DEFAULT_SETTINGS.refundAfterPercent
    );
    if (!amount) return null;
    const recorded = await tx.venueRentalTransaction.findMany({
      where: {
        requestId: request.id,
        purpose: VenueRentalTransactionPurpose.REFUND,
        status: { not: VenueRentalTransactionStatus.CANCELLED },
        isAdjustment: false,
      },
    });
    const missing = amount - recorded.reduce((sum, r) => sum + r.amount, 0);
    if (missing <= 0) return recorded[0] ?? null;
    const open = recorded.find(
      (item) => item.status === VenueRentalTransactionStatus.PENDING
    );
    const refund = open
      ? await tx.venueRentalTransaction.update({
          where: { id: open.id },
          data: { amount: open.amount + missing },
        })
      : await tx.venueRentalTransaction.create({
          data: {
            requestId: request.id,
            purpose: VenueRentalTransactionPurpose.REFUND,
            direction: VenueRentalTransactionDirection.OUT,
            status: VenueRentalTransactionStatus.PENDING,
            amount: missing,
            currency: request.confirmedCurrency || 'VND',
            submittedByUserId: actorId,
          },
        });
    await this.core.createEvent(
      tx,
      request.id,
      actorId,
      VenueRentalEventType.REFUND_REQUIRED,
      { refundId: refund.id, amount: refund.amount }
    );
    return refund;
  }
}
