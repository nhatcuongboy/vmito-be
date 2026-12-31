import { Injectable } from '@nestjs/common';
import { PaymentReminderStatus, PaymentStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

/** Keeps payment reminders in step with the payments they cover. */
@Injectable()
export class PaymentReminderSyncService {
  constructor(private readonly prisma: PrismaService) {}

  // Recompute PaymentReminder status from the current state of its linked payments.
  // Called after submit/approve/reject so reminders stay correct regardless of which
  // UI path (direct payment flow vs reminder flow) was used to change the payment.
  async syncRemindersForPayment(paymentId: string) {
    const links = await this.prisma.paymentReminderPayment.findMany({
      where: { paymentId },
      select: { reminderId: true },
    });

    if (links.length === 0) return;

    const reminderIds = [...new Set(links.map((l) => l.reminderId))];

    for (const reminderId of reminderIds) {
      const reminder = await this.prisma.paymentReminder.findUnique({
        where: { id: reminderId },
        select: {
          status: true,
          payments: { select: { payment: { select: { status: true } } } },
        },
      });

      if (!reminder || reminder.status === PaymentReminderStatus.RESOLVED) {
        continue;
      }

      const paymentStatuses = reminder.payments.map((p) => p.payment.status);
      const allApproved = paymentStatuses.every(
        (s) => s === PaymentStatus.APPROVED
      );
      const anyRejected = paymentStatuses.some(
        (s) => s === PaymentStatus.REJECTED
      );
      const allSubmittedOrBeyond = paymentStatuses.every(
        (s) => s === PaymentStatus.SUBMITTED || s === PaymentStatus.APPROVED
      );

      let nextStatus: PaymentReminderStatus = reminder.status;
      if (allApproved) {
        nextStatus = PaymentReminderStatus.RESOLVED;
      } else if (anyRejected) {
        nextStatus = PaymentReminderStatus.PENDING;
      } else if (allSubmittedOrBeyond) {
        nextStatus = PaymentReminderStatus.AWAITING_CONFIRMATION;
      } else {
        nextStatus = PaymentReminderStatus.PENDING;
      }

      if (nextStatus !== reminder.status) {
        await this.prisma.paymentReminder.update({
          where: { id: reminderId },
          data: {
            status: nextStatus,
            resolvedAt:
              nextStatus === PaymentReminderStatus.RESOLVED ? new Date() : null,
          },
        });
      }
    }
  }
}
