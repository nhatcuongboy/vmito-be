import { Injectable } from '@nestjs/common';
import { RentalSeriesCoreService } from './services/rental-series-core.service';
import { RentalSeriesBookingService } from './services/rental-series-booking.service';
import { RentalSeriesReviewService } from './services/rental-series-review.service';

/**
 * Weekly fixed bookings. A series owns no schedule logic of its own: it fans
 * out to ordinary rentals through `VenueRentalsService`, muting their
 * per-rental notifications and sending one message for the whole series.
 */
@Injectable()
export class VenueRentalSeriesService {
  constructor(
    private readonly core: RentalSeriesCoreService,
    private readonly booking: RentalSeriesBookingService,
    private readonly review: RentalSeriesReviewService
  ) {}

  preview(...args: Parameters<RentalSeriesBookingService['preview']>) {
    return this.booking.preview(...args);
  }

  create(...args: Parameters<RentalSeriesBookingService['create']>) {
    return this.booking.create(...args);
  }

  createManual(
    ...args: Parameters<RentalSeriesBookingService['createManual']>
  ) {
    return this.booking.createManual(...args);
  }

  findOne(...args: Parameters<RentalSeriesCoreService['findOne']>) {
    return this.core.findOne(...args);
  }

  approve(...args: Parameters<RentalSeriesReviewService['approve']>) {
    return this.review.approve(...args);
  }

  reject(...args: Parameters<RentalSeriesReviewService['reject']>) {
    return this.review.reject(...args);
  }

  cancelRemaining(
    ...args: Parameters<RentalSeriesReviewService['cancelRemaining']>
  ) {
    return this.review.cancelRemaining(...args);
  }

  extend(...args: Parameters<RentalSeriesBookingService['extend']>) {
    return this.booking.extend(...args);
  }

  submitPayment(
    ...args: Parameters<RentalSeriesReviewService['submitPayment']>
  ) {
    return this.review.submitPayment(...args);
  }

  approveBatch(...args: Parameters<RentalSeriesReviewService['approveBatch']>) {
    return this.review.approveBatch(...args);
  }

  rejectBatch(...args: Parameters<RentalSeriesReviewService['rejectBatch']>) {
    return this.review.rejectBatch(...args);
  }
}
