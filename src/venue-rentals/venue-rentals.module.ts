import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { PrismaModule } from '../prisma/prisma.module';
import { VenuesModule } from '../venues/venues.module';
import { VenueRentalsController } from './venue-rentals.controller';
import { VenueRentalVenuesController } from './venue-rental-venues.controller';
import { VenueRentalsScheduler } from './venue-rentals.scheduler';
import { VenueRentalsService } from './venue-rentals.service';
import { VenueCourtsController } from './venue-courts.controller';
import { VenueCourtsService } from './venue-courts.service';
import { VenueRentalPaymentsService } from './venue-rental-payments.service';
import { VenueRentalReportService } from './venue-rental-report.service';
import { VenueRentalSeriesController } from './venue-rental-series.controller';
import { VenueRentalSeriesService } from './venue-rental-series.service';

import { VenueRentalCoreService } from './services/venue-rental-core.service';
import { VenueRentalQuotesService } from './services/venue-rental-quotes.service';
import { VenueRentalBookingService } from './services/venue-rental-booking.service';
import { VenueRentalQueriesService } from './services/venue-rental-queries.service';
import { VenueRentalReviewService } from './services/venue-rental-review.service';
import { VenueRentalRescheduleService } from './services/venue-rental-reschedule.service';
import { VenueRentalProposalsService } from './services/venue-rental-proposals.service';
import { VenueRentalLifecycleService } from './services/venue-rental-lifecycle.service';
import { RentalPaymentCoreService } from './services/rental-payment-core.service';
import { RentalPaymentSettingsService } from './services/rental-payment-settings.service';
import { RentalPaymentTransactionsService } from './services/rental-payment-transactions.service';
import { RentalRefundsService } from './services/rental-refunds.service';
import { RentalPaymentLifecycleService } from './services/rental-payment-lifecycle.service';
import { VenueCourtCalendarService } from './services/venue-court-calendar.service';
import { VenueCourtSetupService } from './services/venue-court-setup.service';
import { VenueCourtScheduleService } from './services/venue-court-schedule.service';
import { VenueCourtHoldsService } from './services/venue-court-holds.service';
import { RentalSeriesCoreService } from './services/rental-series-core.service';
import { RentalSeriesBookingService } from './services/rental-series-booking.service';
import { RentalSeriesReviewService } from './services/rental-series-review.service';
@Module({
  imports: [PrismaModule, NotificationsModule, VenuesModule],
  controllers: [
    VenueRentalsController,
    VenueRentalSeriesController,
    VenueRentalVenuesController,
    VenueCourtsController,
  ],
  providers: [
    VenueRentalsService,
    RentalSeriesCoreService,
    RentalSeriesBookingService,
    RentalSeriesReviewService,
    RentalPaymentCoreService,
    RentalPaymentSettingsService,
    RentalPaymentTransactionsService,
    RentalRefundsService,
    RentalPaymentLifecycleService,
    VenueCourtCalendarService,
    VenueCourtSetupService,
    VenueCourtScheduleService,
    VenueCourtHoldsService,
    VenueRentalCoreService,
    VenueRentalQuotesService,
    VenueRentalBookingService,
    VenueRentalQueriesService,
    VenueRentalReviewService,
    VenueRentalRescheduleService,
    VenueRentalProposalsService,
    VenueRentalLifecycleService,
    VenueRentalPaymentsService,
    VenueRentalReportService,
    VenueRentalSeriesService,
    VenueRentalsScheduler,
    VenueCourtsService,
  ],
  exports: [
    VenueRentalsService,
    VenueRentalPaymentsService,
    VenueCourtsService,
  ],
})
export class VenueRentalsModule {}
