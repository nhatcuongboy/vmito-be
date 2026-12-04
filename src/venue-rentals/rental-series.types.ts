import { Prisma, VenueCustomerType } from '@prisma/client';

export const SERIES_INCLUDE = {
  venue: { select: { id: true, name: true, slug: true, timezone: true } },
  requests: {
    orderBy: { createdAt: 'asc' },
    include: {
      quote: { select: { startTime: true, endTime: true, totalAmount: true } },
      transactions: { orderBy: { createdAt: 'desc' } },
    },
  },
} satisfies Prisma.VenueRentalSeriesInclude;

export type Series = Prisma.VenueRentalSeriesGetPayload<{
  include: typeof SERIES_INCLUDE;
}>;

export interface SeriesSchedule {
  startMinute: number;
  endMinute: number;
  courtIds: string[];
  customerType: VenueCustomerType;
}

export type SeriesRow = {
  id: string;
  venueId: string;
  requesterId: string | null;
  contactName: string;
  contactPhone: string;
  notes: string | null;
  customerType: VenueCustomerType;
  startMinute: number;
  endMinute: number;
  courtIds: string[];
  venue: { timezone: string };
};
