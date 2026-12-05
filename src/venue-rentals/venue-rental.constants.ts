import { Prisma } from '@prisma/client';
import type { VenueRentalCoreService } from './services/venue-rental-core.service';

/** How long a submitted request keeps its courts while awaiting review. */
export const PENDING_HOLD_HOURS = 24;

/** `cancellationReason` of a request nobody answered in time. */
export const REQUEST_EXPIRED_REASON = 'REQUEST_EXPIRED';

export const RENTAL_INCLUDE = {
  venue: {
    select: {
      id: true,
      slug: true,
      name: true,
      address: true,
      timezone: true,
      courtSelectionEnabled: true,
    },
  },
  requester: {
    select: { id: true, name: true, email: true, image: true, phone: true },
  },
  quote: true,
  session: {
    select: {
      id: true,
      slug: true,
      name: true,
      startTime: true,
      endTime: true,
    },
  },
  reviewedBy: { select: { id: true, name: true, image: true } },
  cancelledBy: { select: { id: true, name: true, image: true } },
  createdBy: { select: { id: true, name: true, image: true } },
  courtAllocations: {
    where: { status: { in: ['RESERVED' as const, 'CONFIRMED' as const] } },
    include: { court: { select: { id: true, name: true, code: true } } },
  },
  proposals: {
    orderBy: { createdAt: 'desc' as const },
    include: { proposedBy: { select: { id: true, name: true, image: true } } },
  },
  events: {
    orderBy: { createdAt: 'asc' as const },
    include: { actor: { select: { id: true, name: true, image: true } } },
  },
} satisfies Prisma.VenueRentalRequestInclude;

/** A rental request with everything `RENTAL_INCLUDE` loads. */
export type RentalWithVenue = Awaited<
  ReturnType<VenueRentalCoreService['getRequest']>
>;
