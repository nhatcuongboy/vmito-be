import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  VenueRentalSelectionMode,
  VenueRentalSeriesStatus,
  VenueRentalSource,
  VenueRentalStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import type {
  CreateManualRentalSeriesDto,
  CreateRentalSeriesDto,
  ExtendRentalSeriesDto,
  RentalSeriesPlanDto,
} from '../dto/venue-rental-series.dto';
import { withoutRentalNotifications } from '../rental-notify-scope';
import { addDays, dayOfWeek, seriesDates } from '../rental-series';
import { VenueCourtsService } from '../venue-courts.service';
import { VenuePricingService } from '../venue-pricing.service';
import { VenueRentalsService } from '../venue-rentals.service';
import { RentalSeriesCoreService } from './rental-series-core.service';
import { SeriesSchedule, SeriesRow } from '../rental-series.types';

/** Planning and booking a series: preview, create (online/manual), fan-out to rentals and extension. */
@Injectable()
export class RentalSeriesBookingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly pricing: VenuePricingService,
    private readonly courts: VenueCourtsService,
    private readonly rentals: VenueRentalsService,
    private readonly core: RentalSeriesCoreService
  ) {}

  /** What each week would cost and whether it is free. Holds nothing. */
  async preview(venueId: string, dto: RentalSeriesPlanDto, userId: string) {
    const venue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      select: { courtSelectionEnabled: true, timezone: true },
    });
    if (!venue) throw new NotFoundException('Venue not found');
    if (!venue.courtSelectionEnabled) {
      throw new ConflictException({
        code: 'SERIES_UNSUPPORTED',
        message: 'Weekly bookings need the court board to be enabled',
      });
    }
    // Like a re-quote: moving to a series supersedes the caller's open quote,
    // whose hold would otherwise make their own first week look taken.
    await this.prisma.$transaction((tx) =>
      this.courts.releaseRequesterQuoteHolds(tx, venueId, userId, '')
    );
    const weeks = await Promise.all(
      seriesDates(dto.startDate, dto.weeks).map((date) =>
        this.checkWeek(venueId, venue.timezone, date, dto)
      )
    );
    return {
      weeks,
      totalAmount: weeks
        .filter((week) => week.isAvailable)
        .reduce((sum, week) => sum + week.amount, 0),
    };
  }

  private async checkWeek(
    venueId: string,
    timezone: string,
    date: string,
    schedule: SeriesSchedule
  ) {
    const { startTime, endTime } = this.core.times(date, timezone, schedule);
    try {
      const calculation = await this.pricing.calculate(venueId, {
        startTime: startTime.toISOString(),
        endTime: endTime.toISOString(),
        numberOfCourts: schedule.courtIds.length,
        customerType: schedule.customerType,
        courtIds: schedule.courtIds,
        requireFuture: true,
      });
      const isFree = await this.courts.areCourtsFree(
        venueId,
        startTime,
        endTime,
        schedule.courtIds,
        timezone
      );
      return {
        date,
        startTime,
        endTime,
        amount: calculation.totalAmount,
        isAvailable: isFree,
        reason: isFree ? null : 'COURT_UNAVAILABLE',
      };
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      const body = error.getResponse() as { code?: string };
      return {
        date,
        startTime,
        endTime,
        amount: 0,
        isAvailable: false,
        reason: body.code ?? 'UNAVAILABLE',
      };
    }
  }

  /** The bookable dates of a plan, refusing a clash nobody chose to skip. */
  private async bookableDates(
    venueId: string,
    plan: RentalSeriesPlanDto,
    userId: string,
    skipDates: string[] = []
  ) {
    const { weeks } = await this.preview(venueId, plan, userId);
    const wanted = weeks.filter((week) => !skipDates.includes(week.date));
    if (wanted.some((week) => !week.isAvailable)) {
      throw new ConflictException({
        code: 'COURT_UNAVAILABLE',
        message: 'A week in this series is no longer available',
      });
    }
    if (!wanted.length) {
      throw new BadRequestException('A series needs at least one session');
    }
    return wanted.map((week) => week.date);
  }

  async create(dto: CreateRentalSeriesDto, userId: string) {
    const dates = await this.bookableDates(
      dto.venueId,
      dto,
      userId,
      dto.skipDates
    );
    const series = await this.createRow(dto, userId, {
      requesterId: userId,
      source: VenueRentalSource.ONLINE,
      status: VenueRentalSeriesStatus.PENDING,
    });
    await this.bookOnline(series, dates, userId);
    await this.core.notifyManagers(
      series,
      'Yêu cầu đặt cố định mới',
      `Có yêu cầu đặt cố định ${dates.length} buổi cần xử lý.`,
      `series:${series.id}:created`,
      'rental_series_created',
      { count: String(dates.length) }
    );
    return this.core.findOne(series.id, userId, '');
  }

  async createManual(
    dto: CreateManualRentalSeriesDto,
    userId: string,
    role: string
  ) {
    await this.access.assertManager(dto.venueId, userId, role);
    const dates = await this.bookableDates(
      dto.venueId,
      dto,
      userId,
      dto.skipDates
    );
    const series = await this.createRow(dto, userId, {
      requesterId: dto.requesterId ?? null,
      source: VenueRentalSource.MANUAL,
      status: VenueRentalSeriesStatus.ACTIVE,
    });
    await this.bookManual(series, dates, userId, role);
    return this.core.findOne(series.id, userId, role);
  }

  private createRow(
    dto: CreateRentalSeriesDto,
    userId: string,
    origin: {
      requesterId: string | null;
      source: VenueRentalSource;
      status: VenueRentalSeriesStatus;
    }
  ) {
    return this.prisma.venueRentalSeries.create({
      data: {
        ...origin,
        venueId: dto.venueId,
        createdByUserId: userId,
        contactName: dto.contactName.trim(),
        contactPhone: dto.contactPhone.trim(),
        notes: dto.notes?.trim() || null,
        customerType: dto.customerType,
        dayOfWeek: dayOfWeek(dto.startDate),
        startMinute: dto.startMinute,
        endMinute: dto.endMinute,
        courtIds: dto.courtIds,
      },
      include: { venue: { select: { timezone: true } } },
    });
  }

  private async bookOnline(series: SeriesRow, dates: string[], userId: string) {
    await this.fanOut(series, userId, '', dates, async (times) => {
      const quote = await this.rentals.createQuote(
        series.venueId,
        {
          ...times,
          numberOfCourts: series.courtIds.length,
          customerType: series.customerType,
          selectionMode: VenueRentalSelectionMode.SELECT_COURTS,
          courtIds: series.courtIds,
        },
        userId
      );
      return this.rentals.create(
        {
          quoteId: quote.id,
          contactName: series.contactName,
          contactPhone: series.contactPhone,
          notes: series.notes ?? undefined,
        },
        userId
      );
    });
  }

  private async bookManual(
    series: SeriesRow,
    dates: string[],
    userId: string,
    role: string
  ) {
    await this.fanOut(series, userId, role, dates, (times) =>
      this.rentals.createManual(
        {
          ...times,
          venueId: series.venueId,
          requesterId: series.requesterId ?? undefined,
          numberOfCourts: series.courtIds.length,
          customerType: series.customerType,
          selectionMode: VenueRentalSelectionMode.SELECT_COURTS,
          courtIds: series.courtIds,
          contactName: series.contactName,
          contactPhone: series.contactPhone,
          notes: series.notes ?? undefined,
        },
        userId,
        role
      )
    );
  }

  /**
   * Books week by week. Each week is its own transaction, so a clash midway
   * undoes the weeks already booked rather than leaving half a series.
   */
  private async fanOut(
    series: SeriesRow,
    userId: string,
    role: string,
    dates: string[],
    book: (times: { startTime: string; endTime: string }) => Promise<{
      id: string;
    }>
  ) {
    const booked: string[] = [];
    await withoutRentalNotifications(async () => {
      try {
        for (const date of dates) {
          const { startTime, endTime } = this.core.times(
            date,
            series.venue.timezone,
            series
          );
          const rental = await book({
            startTime: startTime.toISOString(),
            endTime: endTime.toISOString(),
          });
          booked.push(rental.id);
          await this.prisma.venueRentalRequest.update({
            where: { id: rental.id },
            data: { seriesId: series.id },
          });
        }
      } catch (error) {
        for (const id of booked) {
          await this.rentals.cancel(id, 'SERIES_FAILED', userId, role);
        }
        if (!(await this.hasLiveSessions(series.id))) {
          await this.prisma.venueRentalSeries.update({
            where: { id: series.id },
            data: { status: VenueRentalSeriesStatus.CANCELLED },
          });
        }
        throw error;
      }
    });
  }

  private async hasLiveSessions(id: string) {
    const live = await this.prisma.venueRentalRequest.count({
      where: {
        seriesId: id,
        status: {
          in: [
            VenueRentalStatus.PENDING,
            VenueRentalStatus.COUNTER_OFFERED,
            VenueRentalStatus.AWAITING_DEPOSIT,
            VenueRentalStatus.CONFIRMED,
          ],
        },
      },
    });
    return live > 0;
  }

  /** Adds weeks after the last one, the same way the series was booked. */
  async extend(
    id: string,
    dto: ExtendRentalSeriesDto,
    userId: string,
    role: string
  ) {
    const series = await this.core.load(id);
    const isRequester = series.requesterId === userId;
    if (!isRequester) {
      await this.access.assertManager(series.venueId, userId, role);
    }
    if (series.status !== VenueRentalSeriesStatus.ACTIVE) {
      throw new ConflictException({
        code: 'INVALID_TRANSITION',
        message: 'Only an active series can be extended',
      });
    }
    const last = series.requests
      .map((request) => request.confirmedStartTime ?? request.quote?.startTime)
      .filter((value): value is Date => value !== undefined && value !== null)
      .sort((a, b) => a.getTime() - b.getTime())
      .at(-1);
    if (!last) throw new BadRequestException('Series has no sessions');
    const lastDate = this.core.dateKey(last, series.venue.timezone);
    const dates = await this.bookableDates(
      series.venueId,
      {
        startDate: addDays(lastDate, 7),
        weeks: dto.weeks,
        startMinute: series.startMinute,
        endMinute: series.endMinute,
        courtIds: series.courtIds,
        customerType: series.customerType,
      },
      userId,
      dto.skipDates
    );
    if (series.source === VenueRentalSource.MANUAL) {
      await this.bookManual(series, dates, userId, role);
    } else {
      await this.bookOnline(series, dates, series.requesterId!);
      await this.prisma.venueRentalSeries.update({
        where: { id },
        data: { status: VenueRentalSeriesStatus.PENDING },
      });
      await this.core.notifyManagers(
        series,
        'Yêu cầu gia hạn lịch cố định',
        `Có yêu cầu thêm ${dates.length} buổi cần xử lý.`,
        `series:${id}:extended:${dates[0]}`,
        'rental_series_created',
        { count: String(dates.length) }
      );
    }
    return this.core.findOne(id, userId, role);
  }
}
