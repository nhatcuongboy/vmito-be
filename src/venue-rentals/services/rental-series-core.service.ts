import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  NotificationType,
  VenueRentalSeriesStatus,
  VenueRentalStatus,
  VenueRentalTransactionDirection,
  VenueRentalTransactionStatus,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import { startOfLocalDay } from '../rental-report';
import { addDays } from '../rental-series';
import { SERIES_INCLUDE, Series, SeriesSchedule } from '../rental-series.types';

/** Shared series helpers: loading, the detail view, schedule times and series-level notifications. */
@Injectable()
export class RentalSeriesCoreService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly notifications: NotificationsService
  ) {}

  async load(id: string) {
    const series = await this.prisma.venueRentalSeries.findUnique({
      where: { id },
      include: SERIES_INCLUDE,
    });
    if (!series) throw new NotFoundException('Rental series not found');
    return series;
  }

  async findOne(id: string, userId: string, role: string) {
    const series = await this.load(id);
    if (series.requesterId !== userId) {
      await this.access.assertManager(series.venueId, userId, role);
    }
    const sessions = series.requests.map((request) =>
      this.session(request, series.venue.timezone)
    );
    const lastDate = sessions
      .map((session) => session.date)
      .sort()
      .at(-1);
    const batches = new Map<
      string,
      { id: string; amount: number; count: number; proofUrl: string | null }
    >();
    for (const request of series.requests) {
      for (const payment of request.transactions) {
        if (
          !payment.batchId ||
          payment.status !== VenueRentalTransactionStatus.SUBMITTED
        ) {
          continue;
        }
        const batch = batches.get(payment.batchId) ?? {
          id: payment.batchId,
          amount: 0,
          count: 0,
          proofUrl: payment.proofUrl,
        };
        batch.amount += payment.amount;
        batch.count += 1;
        batches.set(payment.batchId, batch);
      }
    }
    return {
      id: series.id,
      status: series.status,
      source: series.source,
      venue: series.venue,
      requesterId: series.requesterId,
      contactName: series.contactName,
      contactPhone: series.contactPhone,
      customerType: series.customerType,
      startMinute: series.startMinute,
      endMinute: series.endMinute,
      courtIds: series.courtIds,
      sessions,
      pendingBatches: [...batches.values()],
      nextDate: lastDate ? addDays(lastDate, 7) : null,
    };
  }

  private session(request: Series['requests'][number], timezone: string) {
    const startTime = request.confirmedStartTime ?? request.quote?.startTime;
    const endTime = request.confirmedEndTime ?? request.quote?.endTime;
    const paid = request.transactions
      .filter(
        (payment) =>
          payment.direction === VenueRentalTransactionDirection.IN &&
          payment.status === VenueRentalTransactionStatus.APPROVED
      )
      .reduce((sum, payment) => sum + payment.amount, 0);
    const amount = request.confirmedAmount ?? request.quote?.totalAmount ?? 0;
    const isSubmitted = request.transactions.some(
      (payment) => payment.status === VenueRentalTransactionStatus.SUBMITTED
    );
    return {
      id: request.id,
      status: request.status,
      date: startTime ? this.dateKey(startTime, timezone) : '',
      startTime,
      endTime,
      amount,
      paid,
      due:
        request.status === VenueRentalStatus.AWAITING_DEPOSIT
          ? Math.max(0, (request.depositAmount ?? 0) - paid)
          : request.status === VenueRentalStatus.CONFIRMED
            ? Math.max(0, amount - paid)
            : 0,
      isPaymentSubmitted: isSubmitted,
      noShowAt: request.noShowAt,
    };
  }

  dateKey(instant: Date, timeZone: string) {
    return new Intl.DateTimeFormat('en-CA', { timeZone }).format(instant);
  }

  assertPending(series: { status: VenueRentalSeriesStatus }) {
    if (series.status !== VenueRentalSeriesStatus.PENDING) {
      throw new ConflictException({
        code: 'INVALID_TRANSITION',
        message: 'This series is not waiting for review',
      });
    }
  }

  /**
   * A session to open from a notification, for web and older apps, which
   * route by `rentalRequestId` and know nothing of series.
   */
  private async firstSessionId(seriesId: string) {
    const first = await this.prisma.venueRentalRequest.findFirst({
      where: { seriesId },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    return first?.id;
  }

  async notifyRequester(
    series: { id: string; venueId: string; requesterId: string | null },
    title: string,
    message: string,
    eventKey: string,
    action: string,
    extra: Record<string, string> = {}
  ) {
    if (!series.requesterId) return;
    await this.notifications.createForUser(
      series.requesterId,
      NotificationType.VENUE_RENTAL,
      title,
      message,
      {
        rentalSeriesId: series.id,
        rentalRequestId: await this.firstSessionId(series.id),
        eventKey,
        action,
        ...extra,
      },
      {
        dedupeKey: `venue-rental:${eventKey}:requester:${series.requesterId}`,
        conflictMode: 'ONCE',
      }
    );
  }

  async notifyManagers(
    series: { id: string; venueId: string },
    title: string,
    message: string,
    eventKey: string,
    action: string,
    extra: Record<string, string> = {}
  ) {
    const managers = await this.prisma.venueManager.findMany({
      where: { venueId: series.venueId },
      select: { userId: true },
    });
    await this.notifications.createManyForUsers(
      managers.map((manager) => manager.userId),
      NotificationType.VENUE_RENTAL,
      title,
      message,
      {
        rentalSeriesId: series.id,
        rentalRequestId: await this.firstSessionId(series.id),
        venueId: series.venueId,
        manage: true,
        eventKey,
        action,
        ...extra,
      },
      { dedupeKey: (userId) => `venue-rental:${eventKey}:manager:${userId}` }
    );
  }

  times(date: string, timezone: string, schedule: SeriesSchedule) {
    const dayStart = startOfLocalDay(date, timezone).getTime();
    return {
      startTime: new Date(dayStart + schedule.startMinute * 60_000),
      endTime: new Date(dayStart + schedule.endMinute * 60_000),
    };
  }

  batchPayments(series: Series, batchId: string) {
    const payments = series.requests.flatMap((request) =>
      request.transactions
        .filter(
          (payment) =>
            payment.batchId === batchId &&
            payment.status === VenueRentalTransactionStatus.SUBMITTED
        )
        .map((payment) => ({ requestId: request.id, id: payment.id }))
    );
    if (!payments.length) {
      throw new NotFoundException('Payment batch not found');
    }
    return payments;
  }
}
