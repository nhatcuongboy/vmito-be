import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  VenueRentalSeriesStatus,
  VenueRentalStatus,
  VenueRentalTransactionPurpose,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import type { SubmitSeriesPaymentDto } from '../dto/venue-rental-series.dto';
import { withoutRentalNotifications } from '../rental-notify-scope';
import { VenueRentalPaymentsService } from '../venue-rental-payments.service';
import { VenueRentalsService } from '../venue-rentals.service';
import { RentalSeriesCoreService } from './rental-series-core.service';

/** Manager decisions and payments on a series: approve, reject, cancel remaining and batch payments. */
@Injectable()
export class RentalSeriesReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly rentals: VenueRentalsService,
    private readonly payments: VenueRentalPaymentsService,
    private readonly core: RentalSeriesCoreService
  ) {}

  async approve(id: string, userId: string, role: string) {
    const series = await this.core.load(id);
    await this.access.assertManager(series.venueId, userId, role);
    this.core.assertPending(series);
    let approved = 0;
    await withoutRentalNotifications(async () => {
      for (const request of series.requests) {
        if (request.status !== VenueRentalStatus.PENDING) continue;
        try {
          await this.rentals.approve(request.id, userId, role);
          approved += 1;
        } catch (error) {
          // A week can lapse or start while the manager decides; the others
          // still go through and the failed one stays visible on the series.
          if (!(error instanceof HttpException)) throw error;
        }
      }
    });
    if (!approved) {
      throw new ConflictException({
        code: 'INVALID_TRANSITION',
        message: 'No session in this series could be approved',
      });
    }
    await this.prisma.venueRentalSeries.update({
      where: { id },
      data: { status: VenueRentalSeriesStatus.ACTIVE },
    });
    await this.core.notifyRequester(
      series,
      'Sân đã duyệt lịch cố định',
      `${approved} buổi đã được duyệt.`,
      `series:${id}:approved:${approved}`,
      'rental_series_approved',
      { count: String(approved) }
    );
    return this.core.findOne(id, userId, role);
  }

  async reject(id: string, reason: string, userId: string, role: string) {
    const series = await this.core.load(id);
    await this.access.assertManager(series.venueId, userId, role);
    this.core.assertPending(series);
    await withoutRentalNotifications(async () => {
      for (const request of series.requests) {
        if (request.status === VenueRentalStatus.PENDING) {
          await this.rentals.reject(request.id, reason, userId, role);
        }
      }
    });
    await this.prisma.venueRentalSeries.update({
      where: { id },
      data: { status: VenueRentalSeriesStatus.REJECTED },
    });
    await this.core.notifyRequester(
      series,
      'Sân đã từ chối lịch cố định',
      reason,
      `series:${id}:rejected`,
      'rental_series_rejected',
      { reason }
    );
    return this.core.findOne(id, userId, role);
  }

  /** Ends every session still ahead; ones already played stay as they are. */
  async cancelRemaining(
    id: string,
    reason: string | undefined,
    userId: string,
    role: string
  ) {
    const series = await this.core.load(id);
    const isRequester = series.requesterId === userId;
    if (!isRequester) {
      await this.access.assertManager(series.venueId, userId, role);
    }
    const now = new Date();
    const ahead = series.requests.filter((request) => {
      const start = request.confirmedStartTime ?? request.quote?.startTime;
      return (
        start !== undefined &&
        start > now &&
        request.status !== VenueRentalStatus.CANCELLED &&
        request.status !== VenueRentalStatus.REJECTED &&
        request.status !== VenueRentalStatus.COMPLETED
      );
    });
    const note = reason?.trim() || 'SERIES_CANCELLED';
    await withoutRentalNotifications(async () => {
      for (const request of ahead) {
        await this.rentals.cancel(request.id, note, userId, role);
      }
    });
    await this.prisma.venueRentalSeries.update({
      where: { id },
      data: { status: VenueRentalSeriesStatus.CANCELLED },
    });
    const title = 'Lịch cố định đã bị huỷ';
    const message = `${ahead.length} buổi còn lại đã được huỷ.`;
    const key = `series:${id}:cancelled`;
    const extra = { count: String(ahead.length) };
    if (isRequester) {
      await this.core.notifyManagers(
        series,
        title,
        message,
        key,
        'rental_series_cancelled',
        extra
      );
    } else {
      await this.core.notifyRequester(
        series,
        title,
        message,
        key,
        'rental_series_cancelled',
        extra
      );
    }
    return this.core.findOne(id, userId, role);
  }

  /**
   * One transfer for several sessions. Each session gets its own transaction
   * for what it owes next, sharing a batch id, so the ledger of every rental
   * stays right and the venue still reviews a single proof.
   */
  async submitPayment(id: string, dto: SubmitSeriesPaymentDto, userId: string) {
    const series = await this.core.load(id);
    if (series.requesterId !== userId) {
      throw new ForbiddenException('Rental requester access required');
    }
    const batchId = randomUUID();
    let total = 0;
    await withoutRentalNotifications(async () => {
      for (const requestId of dto.requestIds) {
        const request = series.requests.find((item) => item.id === requestId);
        if (!request) throw new NotFoundException('Series session not found');
        const summary = await this.payments.getSummary(requestId, userId, '');
        const owesDeposit =
          request.status === VenueRentalStatus.AWAITING_DEPOSIT;
        const amount = owesDeposit
          ? summary.depositAmount - summary.depositPaid
          : summary.outstanding;
        if (amount <= 0) continue;
        const payment = await this.payments.submitPayment(
          requestId,
          {
            purpose: owesDeposit
              ? VenueRentalTransactionPurpose.DEPOSIT
              : VenueRentalTransactionPurpose.BALANCE,
            amount,
            proofUrl: dto.proofUrl,
            proofPublicId: dto.proofPublicId,
            notes: dto.notes,
          },
          userId
        );
        await this.prisma.venueRentalTransaction.update({
          where: { id: payment.id },
          data: { batchId },
        });
        total += amount;
      }
    });
    if (!total) {
      throw new ConflictException({
        code: 'PAYMENT_NOT_REQUIRED',
        message: 'Nothing is owed on these sessions',
      });
    }
    await this.core.notifyManagers(
      series,
      'Có chứng từ thanh toán lịch cố định',
      'Khách đã gửi một chứng từ cho nhiều buổi.',
      `series:${id}:batch:${batchId}`,
      'rental_series_payment_submitted',
      { amount: String(total) }
    );
    return this.core.findOne(id, userId, '');
  }

  async approveBatch(
    id: string,
    batchId: string,
    userId: string,
    role: string
  ) {
    const series = await this.core.load(id);
    await this.access.assertManager(series.venueId, userId, role);
    const payments = this.core.batchPayments(series, batchId);
    await withoutRentalNotifications(async () => {
      for (const payment of payments) {
        await this.payments.approvePayment(
          payment.requestId,
          payment.id,
          userId,
          role
        );
      }
    });
    await this.core.notifyRequester(
      series,
      'Sân đã xác nhận thanh toán',
      'Chứng từ cho lịch cố định đã được duyệt.',
      `series:${id}:batch:${batchId}:approved`,
      'rental_series_payment_approved'
    );
    return this.core.findOne(id, userId, role);
  }

  async rejectBatch(
    id: string,
    batchId: string,
    reason: string,
    userId: string,
    role: string
  ) {
    const series = await this.core.load(id);
    await this.access.assertManager(series.venueId, userId, role);
    const payments = this.core.batchPayments(series, batchId);
    await withoutRentalNotifications(async () => {
      for (const payment of payments) {
        await this.payments.rejectPayment(
          payment.requestId,
          payment.id,
          { reason },
          userId,
          role
        );
      }
    });
    await this.core.notifyRequester(
      series,
      'Sân từ chối chứng từ',
      reason,
      `series:${id}:batch:${batchId}:rejected`,
      'rental_series_payment_rejected',
      { reason }
    );
    return this.core.findOne(id, userId, role);
  }
}
