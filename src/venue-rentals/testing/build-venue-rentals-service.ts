import { VenueRentalsService } from '../venue-rentals.service';
import { VenueRentalCoreService } from '../services/venue-rental-core.service';
import { VenueRentalQuotesService } from '../services/venue-rental-quotes.service';
import { VenueRentalBookingService } from '../services/venue-rental-booking.service';
import { VenueRentalQueriesService } from '../services/venue-rental-queries.service';
import { VenueRentalReviewService } from '../services/venue-rental-review.service';
import { VenueRentalRescheduleService } from '../services/venue-rental-reschedule.service';
import { VenueRentalProposalsService } from '../services/venue-rental-proposals.service';
import { VenueRentalLifecycleService } from '../services/venue-rental-lifecycle.service';

/**
 * Wires the VenueRentalsService facade and its sub-services by hand for unit
 * tests, from the same six collaborators the service took before the split.
 */
export function buildVenueRentalsService(
  prisma: never,
  pricing: never,
  access: never,
  notifications: never,
  courts: never,
  payments: never
) {
  const core = new VenueRentalCoreService(
    prisma,
    pricing,
    notifications,
    courts
  );
  const rescheduling = new VenueRentalRescheduleService(
    prisma,
    access,
    courts,
    payments,
    core
  );
  const service = new VenueRentalsService(
    core,
    new VenueRentalQuotesService(prisma, pricing, courts, core),
    new VenueRentalBookingService(prisma, access, courts, payments, core),
    new VenueRentalQueriesService(prisma, access, core),
    new VenueRentalReviewService(prisma, access, courts, payments, core),
    rescheduling,
    new VenueRentalProposalsService(
      prisma,
      access,
      courts,
      payments,
      core,
      rescheduling
    ),
    new VenueRentalLifecycleService(prisma, courts, core)
  );
  return { service, core };
}
