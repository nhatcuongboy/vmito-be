import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionAccessService } from '../../common/session-access/session-access.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { storedPushText } from '../../notifications/push-localization';
import { SubmitPaymentDto } from '../dto';
import { PAYMENT_SELECT } from '../payment-selects.constant';
import { PaymentReminderSyncService } from './payment-reminder-sync.service';

/** A payer marks a payment as paid. */
@Injectable()
export class PaymentSubmissionService {
  private readonly logger = new Logger(PaymentSubmissionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SessionAccessService,
    private readonly notifications: NotificationsService,
    private readonly reminderSync: PaymentReminderSyncService
  ) {}

  // Submit payment (mark as paid)
  async submit(paymentId: string, dto: SubmitPaymentDto, userId: string) {
    const payment = await this.prisma.paymentRecord.findUnique({
      where: { id: paymentId },
      include: {
        player: { select: { userId: true } },
      },
    });

    if (!payment) {
      throw new NotFoundException('Payment record not found');
    }

    // Check if user is the player or the one who registered them
    const canSubmit =
      payment.player.userId === userId || payment.registeredByUserId === userId;

    if (!canSubmit) {
      throw new ForbiddenException(
        'Only the player or registrant can submit payment'
      );
    }

    // Check if payment can be submitted
    if (
      payment.status !== PaymentStatus.PENDING &&
      payment.status !== PaymentStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Payment can only be submitted when status is PENDING or REJECTED'
      );
    }

    const updated = await this.prisma.paymentRecord.update({
      where: { id: paymentId },
      data: {
        paymentMethod: dto.paymentMethod,
        proofImageUrl: dto.proofImageUrl,
        proofNotes: dto.proofNotes,
        status: PaymentStatus.SUBMITTED,
        submittedAt: new Date(),
      },
      select: PAYMENT_SELECT,
    });

    await this.reminderSync.syncRemindersForPayment(paymentId);
    void this.notifyProofSubmitted(payment, userId);

    return updated;
  }

  /** Tells whoever can confirm it: the host and co-hosts with FINANCE. */
  private async notifyProofSubmitted(
    payment: {
      id: string;
      hostId: string;
      sessionId: string;
      amount: number;
    },
    submitterId: string
  ) {
    const data = {
      action: 'payment_proof_submitted',
      sessionId: payment.sessionId,
      paymentId: payment.id,
      amount: payment.amount,
    };
    const { title, message } = storedPushText(data);
    const dedupeKey = `session:${payment.sessionId}:payment:${payment.id}:proof-submitted`;
    try {
      const recipients = await this.access.recipients(
        { id: payment.sessionId, hostId: payment.hostId },
        'FINANCE'
      );
      for (const userId of new Set(recipients)) {
        if (userId === submitterId) continue;
        await this.notifications.createForUser(
          userId,
          'PAYMENT',
          title,
          message,
          data,
          {
            // A resubmission after a rejection refreshes the same row. The
            // host keeps the key their existing rows already have.
            dedupeKey:
              userId === payment.hostId
                ? dedupeKey
                : `${dedupeKey}:user:${userId}`,
            conflictMode: 'COALESCE',
          }
        );
      }
    } catch (error) {
      this.logger.warn(
        `Payment proof notification failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
