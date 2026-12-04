import { VenueCourtsService } from '../venue-courts.service';
import { VenueCourtCalendarService } from '../services/venue-court-calendar.service';
import { VenueCourtSetupService } from '../services/venue-court-setup.service';
import { VenueCourtScheduleService } from '../services/venue-court-schedule.service';
import { VenueCourtHoldsService } from '../services/venue-court-holds.service';

/** Wires VenueCourtsService and its sub-services by hand for unit tests. */
export function buildVenueCourtsService(
  prisma: never,
  access: never,
  pricing: never
) {
  const calendar = new VenueCourtCalendarService(pricing);
  const setup = new VenueCourtSetupService(prisma, access, pricing, calendar);
  const schedule = new VenueCourtScheduleService(
    prisma,
    access,
    pricing,
    calendar
  );
  const holds = new VenueCourtHoldsService(prisma, access, pricing, calendar);
  const service = new VenueCourtsService(calendar, setup, schedule, holds);
  return { service, calendar, setup, schedule, holds };
}
