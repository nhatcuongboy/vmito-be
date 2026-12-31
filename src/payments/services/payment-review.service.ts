import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionAccessService } from '../../common/session-access/session-access.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { ApprovePaymentDto, BulkApproveDto, RejectPaymentDto } from '../dto';
import { PAYMENT_SELECT } from '../payment-selects.constant';
import { PaymentReminderSyncService } from './payment-reminder-sync.service';

/** A host, or a co-host with FINANCE, confirms or rejects payments. */
@Injectable()
export class PaymentReviewService {
  private readonly logger = new Logger(PaymentReviewService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SessionAccessService,
    private readonly notifications: NotificationsService,
    private readonly reminderSync: PaymentReminderSyncService
  ) {}

  // Approve payment (host)
  async approve(
    paymentId: string,
    dto: ApprovePaymentDto,
    userId: string,
    role?: string
  ) {
    const payment = await this.prisma.paymentRecord.findUnique({
      where: { id: paymentId },
      include: {
        session: {
          select: { id: true, hostId: true, status: true, name: true },
        },
        player: { select: { userId: true } },
      },
    });

    if (!payment) {
      throw new NotFoundException('Payment record not found');
    }

    // The ledger scope settles what is owed. Rewriting the amount is a billing
    // decision, like the fee config.
    const isAmountChanged =
      dto.amount !== undefined && dto.amount !== payment.amount;
    await this.access.assertAccess(
      payment.session,
      userId,
      role,
      isAmountChanged ? 'SESSION' : 'FINANCE',
      'payment.approve'
    );
    this.access.assertNotOwnRecord(payment.session.hostId, userId, role, [
      payment.player.userId,
      payment.registeredByUserId,
    ]);

    if (
      payment.status !== PaymentStatus.SUBMITTED &&
      payment.status !== PaymentStatus.PENDING &&
      payment.status !== PaymentStatus.APPROVED &&
      payment.status !== PaymentStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Payment can only be approved when status is SUBMITTED, PENDING, APPROVED or REJECTED'
      );
    }

    const updated = await this.prisma.paymentRecord.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.APPROVED,
        hostNotes: dto.hostNotes,
        approvedAt:
          payment.status === PaymentStatus.APPROVED
            ? payment.approvedAt
            : new Date(),
        approvedById:
          payment.status === PaymentStatus.APPROVED
            ? payment.approvedById
            : userId,
        rejectedAt: null, // Clear rejection date if approving
        ...(dto.amount !== undefined && { amount: dto.amount }),
        ...(dto.paymentMethod !== undefined && {
          paymentMethod: dto.paymentMethod,
        }),
      },
      select: PAYMENT_SELECT,
    });

    await this.reminderSync.syncRemindersForPayment(paymentId);

    const payerId = payment.player.userId || payment.registeredByUserId;
    // Only a real change of status is news; saving an approved one again is not.
    const isNewlyApproved = payment.status !== PaymentStatus.APPROVED;
    if (payerId && payerId !== userId && isNewlyApproved) {
      void this.notifications
        .createForUser(
          payerId,
          'PAYMENT',
          'Đã xác nhận thu tiền',
          `Khoản thanh toán ${updated.amount.toLocaleString('vi-VN')}đ cho kèo "${payment.session.name || 'Badminton Session'}" đã được xác nhận là đã thu.`,
          {
            action: 'payment_collected',
            sessionId: payment.session.id,
            sessionName: payment.session.name || 'Badminton Session',
            paymentId: updated.id,
            amount: updated.amount,
          },
          {
            // A later round (resubmitted, then decided again) must notify again.
            dedupeKey: `session:${payment.session.id}:payment:${updated.id}:approved`,
            conflictMode: 'COALESCE',
          }
        )
        .catch((error: unknown) => {
          this.logger.warn(
            `Payment approve push failed: ${error instanceof Error ? error.message : String(error)}`
          );
        });
    }

    return updated;
  }

  // Reject payment (host)
  async reject(
    paymentId: string,
    dto: RejectPaymentDto,
    userId: string,
    role?: string
  ) {
    const payment = await this.prisma.paymentRecord.findUnique({
      where: { id: paymentId },
      include: {
        session: {
          select: { id: true, hostId: true, status: true, name: true },
        },
        player: { select: { userId: true } },
      },
    });

    if (!payment) {
      throw new NotFoundException('Payment record not found');
    }

    await this.access.assertAccess(
      payment.session,
      userId,
      role,
      'FINANCE',
      'payment.reject'
    );
    this.access.assertNotOwnRecord(payment.session.hostId, userId, role, [
      payment.player.userId,
      payment.registeredByUserId,
    ]);

    if (
      payment.status !== PaymentStatus.SUBMITTED &&
      payment.status !== PaymentStatus.PENDING &&
      payment.status !== PaymentStatus.APPROVED &&
      payment.status !== PaymentStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Payment can only be rejected when status is SUBMITTED, PENDING, APPROVED or REJECTED'
      );
    }

    const updated = await this.prisma.paymentRecord.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.REJECTED,
        hostNotes: dto.hostNotes,
        rejectedAt:
          payment.status === PaymentStatus.REJECTED
            ? payment.rejectedAt
            : new Date(),
        approvedAt: null, // Clear approval date if rejecting
        approvedById: null,
      },
      select: PAYMENT_SELECT,
    });

    await this.reminderSync.syncRemindersForPayment(paymentId);

    const payerId = payment.player.userId || payment.registeredByUserId;
    const isNewlyRejected = payment.status !== PaymentStatus.REJECTED;
    if (payerId && payerId !== userId && isNewlyRejected) {
      void this.notifications
        .createForUser(
          payerId,
          'PAYMENT',
          'Minh chứng thanh toán bị từ chối',
          `Minh chứng thanh toán cho kèo "${payment.session.name || 'Badminton Session'}" đã bị từ chối.${dto.hostNotes ? ` Lý do: ${dto.hostNotes}` : ''}`,
          {
            action: 'payment_proof_rejected',
            sessionId: payment.session.id,
            sessionName: payment.session.name || 'Badminton Session',
            paymentId: updated.id,
            amount: updated.amount,
            ...(dto.hostNotes ? { hostNotes: dto.hostNotes } : {}),
          },
          {
            // A later round (resubmitted, then decided again) must notify again.
            dedupeKey: `session:${payment.session.id}:payment:${updated.id}:rejected`,
            conflictMode: 'COALESCE',
          }
        )
        .catch((error: unknown) => {
          this.logger.warn(
            `Payment reject push failed: ${error instanceof Error ? error.message : String(error)}`
          );
        });
    }

    return updated;
  }

  // Bulk approve payments
  async bulkApprove(dto: BulkApproveDto, userId: string, role?: string) {
    let approved = 0;
    let failed = 0;

    for (const paymentId of dto.paymentIds) {
      try {
        await this.approve(
          paymentId,
          { hostNotes: dto.hostNotes },
          userId,
          role
        );
        approved++;
      } catch {
        failed++;
      }
    }

    return { approved, failed };
  }
}
