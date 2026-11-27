import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { VENUE_PUBLIC_OMIT } from '../../venues/venues.service';
import { TournamentVenue } from '@prisma/client';

/** Tournament venues (TournamentVenue rows) and the primary venue pointer. */
@Injectable()
export class TournamentVenuesService {
  constructor(private readonly prisma: PrismaService) {}

  // --- Tournament Venues ---
  async getVenues(tournamentId: string) {
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');

    // The swagger plugin infers this endpoint's response schema from the
    // return type. The untyped result keeps the published schema (`object`)
    // that vmito_app's generated client was built from; typing it would
    // regenerate as an array. Change it together with an app regeneration.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    return (this.prisma as any).tournamentVenue.findMany({
      where: { tournamentId },
      include: {
        venue: { omit: VENUE_PUBLIC_OMIT },
        courts: {
          orderBy: { courtNumber: 'asc' },
          include: {
            // Usage counters so the client can warn before deleting a court
            // that has assigned matches or schedule slots.
            _count: { select: { matches: true, courtTimeSlots: true } },
          },
        },
      },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });
  }

  async addVenue(
    tournamentId: string,
    dto: {
      venueId?: string;
      name?: string;
      acronym?: string;
      placeId?: string;
      address?: string;
      lat?: number;
      lng?: number;
      district?: string;
      city?: string;
      courts?: { id?: string; courtNumber: number; courtName?: string }[];
    }
  ) {
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');

    let tournamentVenue: TournamentVenue;

    // Resolve to a directory venue when possible (find-only, never create):
    // an explicit venueId must exist; otherwise a Google placeId that matches
    // an existing Venue upgrades the request from inline to linked mode.
    let linkedVenueId = dto.venueId ?? null;
    if (linkedVenueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: linkedVenueId },
      });
      if (!venue) throw new NotFoundException('Venue not found');
    } else if (dto.placeId) {
      const venue = await this.prisma.venue.findUnique({
        where: { placeId: dto.placeId },
      });
      if (venue) linkedVenueId = venue.id;
    }

    if (linkedVenueId) {
      // ── Linked mode ──────────────────────────────────────────────────────
      // Upsert by (tournamentId, venueId)
      const existing = await this.prisma.tournamentVenue.findFirst({
        where: { tournamentId, venueId: linkedVenueId },
      });

      if (existing) {
        tournamentVenue = existing;
      } else {
        tournamentVenue = await this.prisma.tournamentVenue.create({
          data: { tournamentId, venueId: linkedVenueId },
        });
      }
    } else {
      // ── Inline mode ───────────────────────────────────────────────────────
      // Store address fields directly — no Venue record is created.
      if (!dto.name) throw new Error('name is required for inline venue mode');

      tournamentVenue = await this.prisma.tournamentVenue.create({
        data: {
          tournamentId,
          venueId: null,
          name: dto.name,
          acronym: dto.acronym ?? null,
          placeId: dto.placeId ?? null,
          address: dto.address ?? null,
          lat: dto.lat ?? null,
          lng: dto.lng ?? null,
          district: dto.district ?? null,
          city: dto.city ?? null,
        },
      });
    }

    if (dto.courts && dto.courts.length > 0) {
      // Diff-sync the venue's courts instead of delete-recreate: surviving
      // courts keep their ids, so match court assignments (Match.courtId,
      // SetNull on delete) and schedule court slots (CourtTimeSlot, Cascade)
      // are only lost for courts the host explicitly removed.
      const currentCourts = await this.prisma.tournamentCourt.findMany({
        where: { tournamentVenueId: tournamentVenue.id },
        orderBy: { courtNumber: 'asc' },
      });
      const currentById = new Map(currentCourts.map((c) => [c.id, c]));
      const keptIds = new Set(
        dto.courts
          .filter((c) => c.id && currentById.has(c.id))
          .map((c) => c.id!)
      );

      // 1) Delete only the courts removed from the list.
      const removedIds = currentCourts
        .filter((c) => !keptIds.has(c.id))
        .map((c) => c.id);
      if (removedIds.length > 0) {
        await this.prisma.tournamentCourt.deleteMany({
          where: { id: { in: removedIds } },
        });
      }

      // 2) Rename kept courts in place (courtNumber never changes here).
      for (const c of dto.courts) {
        if (!c.id) continue;
        const current = currentById.get(c.id);
        if (!current) continue;
        const nextName = c.courtName ?? null;
        if ((current.courtName ?? null) !== nextName) {
          await this.prisma.tournamentCourt.update({
            where: { id: c.id },
            data: { courtName: nextName },
          });
        }
      }

      // 3) Create new courts with the next free courtNumber in the tournament
      //    (computed after deletion so freed numbers can be reused).
      const newCourts = dto.courts.filter(
        (c) => !c.id || !currentById.has(c.id)
      );
      if (newCourts.length > 0) {
        const maxCourt = await this.prisma.tournamentCourt.aggregate({
          where: { tournamentId },
          _max: { courtNumber: true },
        });
        let nextCourtNumber = (maxCourt._max.courtNumber ?? 0) + 1;
        await this.prisma.tournamentCourt.createMany({
          data: newCourts.map((c) => ({
            tournamentId,
            tournamentVenueId: tournamentVenue.id,
            courtNumber: nextCourtNumber++,
            courtName: c.courtName,
          })),
        });
      }
    }

    // The first venue a tournament gets becomes its main location.
    const primary = await this.prisma.tournamentVenue.findFirst({
      where: { tournamentId, isPrimary: true },
      select: { id: true },
    });
    if (!primary) {
      await this.setPrimaryVenue(tournamentId, tournamentVenue.id);
    }

    return this.prisma.tournamentVenue.findUnique({
      where: { id: tournamentVenue.id },
      include: {
        venue: true,
        courts: { orderBy: { courtNumber: 'asc' } },
      },
    });
  }

  /**
   * Elects which venue is shown as the main location on public pages. Unlike
   * `Tournament.venueId` this works for inline (address-only) venues; that
   * column is kept as a mirror so venue-based browse filters keep working.
   */
  async setPrimaryVenue(
    tournamentId: string,
    tournamentVenueId: string
  ): Promise<unknown> {
    const target = await this.prisma.tournamentVenue.findFirst({
      where: { id: tournamentVenueId, tournamentId },
    });
    if (!target)
      throw new NotFoundException('Venue not linked to this tournament');

    await this.prisma.$transaction(async (tx) => {
      const db = tx;
      await db.tournamentVenue.updateMany({
        where: { tournamentId, isPrimary: true, id: { not: target.id } },
        data: { isPrimary: false },
      });
      await db.tournamentVenue.update({
        where: { id: target.id },
        data: { isPrimary: true },
      });
      await db.tournament.update({
        where: { id: tournamentId },
        data: { venueId: target.venueId ?? null },
      });
    });

    return this.prisma.tournamentVenue.findUnique({
      where: { id: target.id },
      include: {
        venue: { omit: VENUE_PUBLIC_OMIT },
        courts: { orderBy: { courtNumber: 'asc' } },
      },
    });
  }

  async removeVenue(tournamentId: string, venueOrRecordId: string) {
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');

    // Support both linked mode (venueId) and inline mode (tournamentVenue.id)
    const tournamentVenue = await this.prisma.tournamentVenue.findFirst({
      where: {
        tournamentId,
        OR: [{ venueId: venueOrRecordId }, { id: venueOrRecordId }],
      },
    });
    if (!tournamentVenue)
      throw new NotFoundException('Venue not linked to this tournament');

    // Hard-delete the courts that belonged to this venue so we don't leave
    // dangling "orphan" rows (tournamentVenueId = NULL). Match.courtId is
    // optional and will be set to NULL automatically by Prisma.
    await this.prisma.tournamentCourt.deleteMany({
      where: { tournamentVenueId: tournamentVenue.id },
    });

    await this.prisma.tournamentVenue.delete({
      where: { id: tournamentVenue.id },
    });

    // If the removed venue was the main location, promote the oldest remaining
    // one so public pages never lose their venue.
    if (tournamentVenue.isPrimary) {
      const next = await this.prisma.tournamentVenue.findFirst({
        where: { tournamentId },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (next) {
        await this.setPrimaryVenue(tournamentId, next.id);
      } else if (tournament.venueId) {
        await this.prisma.tournament.update({
          where: { id: tournamentId },
          data: { venueId: null },
        });
      }
    }

    return { success: true };
  }
}
