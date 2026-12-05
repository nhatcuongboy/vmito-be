import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { VenuePricingService } from '../venue-pricing.service';

/** Venue-local time helpers and the per-venue-day advisory lock. */
@Injectable()
export class VenueCourtCalendarService {
  constructor(private readonly pricing: VenuePricingService) {}

  async lockVenueDay(
    tx: Prisma.TransactionClient,
    venueId: string,
    startTime: Date,
    timezone: string
  ) {
    const key = `${venueId}:${this.pricing.getLocalDateKey(startTime, timezone)}`;
    await tx.$queryRawUnsafe(
      'SELECT pg_advisory_xact_lock(hashtext($1))::text AS lock_result',
      key
    );
  }

  toUtc(date: string, minute: number, timezone: string) {
    const [year, month, day] = date.split('-').map(Number);
    const localTarget = Date.UTC(year, month - 1, day, 0, minute);
    let candidate = new Date(localTarget);
    for (let index = 0; index < 3; index += 1) {
      const parts = this.localParts(candidate, timezone);
      const rendered = Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        0,
        parts.minute
      );
      candidate = new Date(candidate.getTime() + localTarget - rendered);
    }
    return candidate;
  }

  dayOfWeek(date: string) {
    const [year, month, day] = date.split('-').map(Number);
    const value = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    return value === 0 ? 7 : value;
  }

  private localParts(value: Date, timezone: string) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(value);
    const read = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((part) => part.type === type)?.value || 0);
    return {
      year: read('year'),
      month: read('month'),
      day: read('day'),
      minute: read('hour') * 60 + read('minute'),
    };
  }

  courtUnavailable(): never {
    throw new ConflictException({
      code: 'COURT_UNAVAILABLE',
      message: 'One or more selected courts are no longer available',
    });
  }
}
