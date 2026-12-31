import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { SessionPaymentsService } from './services/session-payments.service';
import { PaymentSubmissionService } from './services/payment-submission.service';
import { PaymentReviewService } from './services/payment-review.service';
import { PaymentTransactionsService } from './services/payment-transactions.service';
import { PaymentReminderSyncService } from './services/payment-reminder-sync.service';
import { HostReportController } from './reports/host-report.controller';
import { HostReportService } from './reports/host-report.service';
import { MySpendingReportController } from './reports/my-spending-report.controller';
import { MySpendingReportService } from './reports/my-spending-report.service';
import { MyUnpaidPaymentsService } from './my-unpaid-payments.service';
import { SessionAccessModule } from '../common/session-access/session-access.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [PrismaModule, SessionAccessModule, NotificationsModule],
  controllers: [
    PaymentsController,
    HostReportController,
    MySpendingReportController,
  ],
  providers: [
    PaymentsService,
    SessionPaymentsService,
    PaymentSubmissionService,
    PaymentReviewService,
    PaymentTransactionsService,
    PaymentReminderSyncService,
    HostReportService,
    MySpendingReportService,
    MyUnpaidPaymentsService,
  ],
  exports: [PaymentsService],
})
export class PaymentsModule {}
