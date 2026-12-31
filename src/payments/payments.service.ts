import { Injectable } from '@nestjs/common';
import { SessionPaymentsService } from './services/session-payments.service';
import { PaymentSubmissionService } from './services/payment-submission.service';
import { PaymentReviewService } from './services/payment-review.service';
import { PaymentTransactionsService } from './services/payment-transactions.service';

/**
 * Facade for payment use cases: every method is delegated to a focused service
 * under `./services/`, so callers keep one entry point and an unchanged API.
 */
@Injectable()
export class PaymentsService {
  constructor(
    private readonly sessionPayments: SessionPaymentsService,
    private readonly submission: PaymentSubmissionService,
    private readonly review: PaymentReviewService,
    private readonly transactions: PaymentTransactionsService
  ) {}

  // ---- SessionPaymentsService
  findBySession(...args: Parameters<SessionPaymentsService['findBySession']>) {
    return this.sessionPayments.findBySession(...args);
  }

  findMyPayments(
    ...args: Parameters<SessionPaymentsService['findMyPayments']>
  ) {
    return this.sessionPayments.findMyPayments(...args);
  }

  setSplitAmount(
    ...args: Parameters<SessionPaymentsService['setSplitAmount']>
  ) {
    return this.sessionPayments.setSplitAmount(...args);
  }

  getSessionStats(
    ...args: Parameters<SessionPaymentsService['getSessionStats']>
  ) {
    return this.sessionPayments.getSessionStats(...args);
  }

  // ---- PaymentSubmissionService
  submit(...args: Parameters<PaymentSubmissionService['submit']>) {
    return this.submission.submit(...args);
  }

  // ---- PaymentReviewService
  approve(...args: Parameters<PaymentReviewService['approve']>) {
    return this.review.approve(...args);
  }

  reject(...args: Parameters<PaymentReviewService['reject']>) {
    return this.review.reject(...args);
  }

  bulkApprove(...args: Parameters<PaymentReviewService['bulkApprove']>) {
    return this.review.bulkApprove(...args);
  }

  // ---- PaymentTransactionsService
  getPlayerTransactionSummary(
    ...args: Parameters<
      PaymentTransactionsService['getPlayerTransactionSummary']
    >
  ) {
    return this.transactions.getPlayerTransactionSummary(...args);
  }

  getHostTransactionSummary(
    ...args: Parameters<PaymentTransactionsService['getHostTransactionSummary']>
  ) {
    return this.transactions.getHostTransactionSummary(...args);
  }

  getPlayerTransactionsWithHost(
    ...args: Parameters<
      PaymentTransactionsService['getPlayerTransactionsWithHost']
    >
  ) {
    return this.transactions.getPlayerTransactionsWithHost(...args);
  }

  getHostTransactionsWithUser(
    ...args: Parameters<
      PaymentTransactionsService['getHostTransactionsWithUser']
    >
  ) {
    return this.transactions.getHostTransactionsWithUser(...args);
  }
}
