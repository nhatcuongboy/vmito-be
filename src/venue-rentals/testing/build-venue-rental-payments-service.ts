import { VenueRentalPaymentsService } from '../venue-rental-payments.service';
import { RentalPaymentCoreService } from '../services/rental-payment-core.service';
import { RentalPaymentSettingsService } from '../services/rental-payment-settings.service';
import { RentalPaymentTransactionsService } from '../services/rental-payment-transactions.service';
import { RentalRefundsService } from '../services/rental-refunds.service';
import { RentalPaymentLifecycleService } from '../services/rental-payment-lifecycle.service';

/** Wires VenueRentalPaymentsService and its sub-services by hand for unit tests. */
export function buildVenueRentalPaymentsService(
  prisma: never,
  access: never,
  notifications: never
) {
  const core = new RentalPaymentCoreService(prisma, access, notifications);
  const refunds = new RentalRefundsService(prisma, access, core);
  const service = new VenueRentalPaymentsService(
    new RentalPaymentSettingsService(prisma, access, core),
    new RentalPaymentTransactionsService(prisma, access, core, refunds),
    refunds,
    new RentalPaymentLifecycleService(prisma, core, refunds)
  );
  return { service, core, refunds };
}
