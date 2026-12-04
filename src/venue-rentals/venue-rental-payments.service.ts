import { Injectable } from '@nestjs/common';
import { RentalPaymentSettingsService } from './services/rental-payment-settings.service';
import { RentalPaymentTransactionsService } from './services/rental-payment-transactions.service';
import { RentalRefundsService } from './services/rental-refunds.service';
import { RentalPaymentLifecycleService } from './services/rental-payment-lifecycle.service';

export {
  calculateRentalDeposit,
  calculateRentalRefund,
} from './rental-payment-policy';

@Injectable()
export class VenueRentalPaymentsService {
  constructor(
    private readonly settings: RentalPaymentSettingsService,
    private readonly transactions: RentalPaymentTransactionsService,
    private readonly refunds: RentalRefundsService,
    private readonly lifecycle: RentalPaymentLifecycleService
  ) {}

  getSettings(
    ...args: Parameters<RentalPaymentSettingsService['getSettings']>
  ) {
    return this.settings.getSettings(...args);
  }

  getPublicPolicy(
    ...args: Parameters<RentalPaymentSettingsService['getPublicPolicy']>
  ) {
    return this.settings.getPublicPolicy(...args);
  }

  setRefundAccount(
    ...args: Parameters<RentalPaymentSettingsService['setRefundAccount']>
  ) {
    return this.settings.setRefundAccount(...args);
  }

  updateSettings(
    ...args: Parameters<RentalPaymentSettingsService['updateSettings']>
  ) {
    return this.settings.updateSettings(...args);
  }

  buildSnapshot(
    ...args: Parameters<RentalPaymentSettingsService['buildSnapshot']>
  ) {
    return this.settings.buildSnapshot(...args);
  }

  getSummary(
    ...args: Parameters<RentalPaymentTransactionsService['getSummary']>
  ) {
    return this.transactions.getSummary(...args);
  }

  submitPayment(
    ...args: Parameters<RentalPaymentTransactionsService['submitPayment']>
  ) {
    return this.transactions.submitPayment(...args);
  }

  recordCash(
    ...args: Parameters<RentalPaymentTransactionsService['recordCash']>
  ) {
    return this.transactions.recordCash(...args);
  }

  approvePayment(
    ...args: Parameters<RentalPaymentTransactionsService['approvePayment']>
  ) {
    return this.transactions.approvePayment(...args);
  }

  rejectPayment(
    ...args: Parameters<RentalPaymentTransactionsService['rejectPayment']>
  ) {
    return this.transactions.rejectPayment(...args);
  }

  completeRefund(...args: Parameters<RentalRefundsService['completeRefund']>) {
    return this.refunds.completeRefund(...args);
  }

  settleReschedule(
    ...args: Parameters<RentalRefundsService['settleReschedule']>
  ) {
    return this.refunds.settleReschedule(...args);
  }

  createRefundForCancellation(
    ...args: Parameters<RentalRefundsService['createRefundForCancellation']>
  ) {
    return this.refunds.createRefundForCancellation(...args);
  }

  processLifecycle(
    ...args: Parameters<RentalPaymentLifecycleService['processLifecycle']>
  ) {
    return this.lifecycle.processLifecycle(...args);
  }
}
