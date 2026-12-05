import { Injectable } from '@nestjs/common';
import { VenueRentalCoreService } from './services/venue-rental-core.service';
import { VenueRentalQuotesService } from './services/venue-rental-quotes.service';
import { VenueRentalBookingService } from './services/venue-rental-booking.service';
import { VenueRentalQueriesService } from './services/venue-rental-queries.service';
import { VenueRentalReviewService } from './services/venue-rental-review.service';
import { VenueRentalRescheduleService } from './services/venue-rental-reschedule.service';
import { VenueRentalProposalsService } from './services/venue-rental-proposals.service';
import { VenueRentalLifecycleService } from './services/venue-rental-lifecycle.service';

@Injectable()
export class VenueRentalsService {
  constructor(
    private readonly core: VenueRentalCoreService,
    private readonly quotes: VenueRentalQuotesService,
    private readonly booking: VenueRentalBookingService,
    private readonly queries: VenueRentalQueriesService,
    private readonly review: VenueRentalReviewService,
    private readonly rescheduling: VenueRentalRescheduleService,
    private readonly proposals: VenueRentalProposalsService,
    private readonly lifecycle: VenueRentalLifecycleService
  ) {}

  createQuote(...args: Parameters<VenueRentalQuotesService['createQuote']>) {
    return this.quotes.createQuote(...args);
  }

  availability(...args: Parameters<VenueRentalQuotesService['availability']>) {
    return this.quotes.availability(...args);
  }

  create(...args: Parameters<VenueRentalBookingService['create']>) {
    return this.booking.create(...args);
  }

  createManual(...args: Parameters<VenueRentalBookingService['createManual']>) {
    return this.booking.createManual(...args);
  }

  reallocateCourts(
    ...args: Parameters<VenueRentalBookingService['reallocateCourts']>
  ) {
    return this.booking.reallocateCourts(...args);
  }

  findMine(...args: Parameters<VenueRentalQueriesService['findMine']>) {
    return this.queries.findMine(...args);
  }

  findManaged(...args: Parameters<VenueRentalQueriesService['findManaged']>) {
    return this.queries.findManaged(...args);
  }

  findAttention(
    ...args: Parameters<VenueRentalQueriesService['findAttention']>
  ) {
    return this.queries.findAttention(...args);
  }

  findOne(...args: Parameters<VenueRentalQueriesService['findOne']>) {
    return this.queries.findOne(...args);
  }

  approve(...args: Parameters<VenueRentalReviewService['approve']>) {
    return this.review.approve(...args);
  }

  reject(...args: Parameters<VenueRentalReviewService['reject']>) {
    return this.review.reject(...args);
  }

  propose(...args: Parameters<VenueRentalProposalsService['propose']>) {
    return this.proposals.propose(...args);
  }

  acceptProposal(
    ...args: Parameters<VenueRentalProposalsService['acceptProposal']>
  ) {
    return this.proposals.acceptProposal(...args);
  }

  declineProposal(
    ...args: Parameters<VenueRentalProposalsService['declineProposal']>
  ) {
    return this.proposals.declineProposal(...args);
  }

  reschedule(...args: Parameters<VenueRentalRescheduleService['reschedule']>) {
    return this.rescheduling.reschedule(...args);
  }

  withdrawReschedule(
    ...args: Parameters<VenueRentalRescheduleService['withdrawReschedule']>
  ) {
    return this.rescheduling.withdrawReschedule(...args);
  }

  markNoShow(...args: Parameters<VenueRentalReviewService['markNoShow']>) {
    return this.review.markNoShow(...args);
  }

  clearNoShow(...args: Parameters<VenueRentalReviewService['clearNoShow']>) {
    return this.review.clearNoShow(...args);
  }

  customerHistory(
    ...args: Parameters<VenueRentalQueriesService['customerHistory']>
  ) {
    return this.queries.customerHistory(...args);
  }

  cancel(...args: Parameters<VenueRentalReviewService['cancel']>) {
    return this.review.cancel(...args);
  }

  linkSession(...args: Parameters<VenueRentalReviewService['linkSession']>) {
    return this.review.linkSession(...args);
  }

  processLifecycle(
    ...args: Parameters<VenueRentalLifecycleService['processLifecycle']>
  ) {
    return this.lifecycle.processLifecycle(...args);
  }

  getRequest(...args: Parameters<VenueRentalCoreService['getRequest']>) {
    return this.core.getRequest(...args);
  }
}
