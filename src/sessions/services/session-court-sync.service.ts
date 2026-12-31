import { Injectable } from '@nestjs/common';
import { CourtDirection } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateSessionDto } from '../dto/update-session.dto';

/** Brings a session's courts in line with an edit of the session. */
@Injectable()
export class SessionCourtSyncService {
  constructor(private readonly prisma: PrismaService) {}

  /** [existingSession] is the session as it was before the edit. */
  async sync(
    id: string,
    updateSessionDto: UpdateSessionDto,
    existingSession: { numberOfCourts: number }
  ) {
    // Handle court sync when courts array is explicitly provided.
    // Uses id-based matching to safely create, update, and delete courts
    // without conflicts from custom court numbers.
    if (updateSessionDto.courts && Array.isArray(updateSessionDto.courts)) {
      const existingCourts = await this.prisma.court.findMany({
        where: { sessionId: id },
        orderBy: { courtNumber: 'asc' },
      });

      const existingCourtMap = new Map(existingCourts.map((c) => [c.id, c]));

      const courtsWithId = updateSessionDto.courts.filter(
        (c) => c.id && existingCourtMap.has(c.id)
      );
      const courtsToCreate = updateSessionDto.courts.filter((c) => !c.id);
      const keptIds = new Set(courtsWithId.map((c) => c.id));
      const courtsToDelete = existingCourts.filter((c) => !keptIds.has(c.id));

      // Delete removed courts (only if they have no active match)
      if (courtsToDelete.length > 0) {
        await this.prisma.court.deleteMany({
          where: {
            id: { in: courtsToDelete.map((c) => c.id) },
            status: 'EMPTY',
          },
        });
      }

      // Two-pass rename to avoid unique constraint conflicts during renaming
      if (courtsWithId.length > 0) {
        // Pass 1: assign temp courtNumbers
        for (let i = 0; i < courtsWithId.length; i++) {
          await this.prisma.court.update({
            where: { id: courtsWithId[i].id as string },
            data: { courtNumber: 100000 + i },
          });
        }
        // Pass 2: set final values
        for (const courtConfig of courtsWithId) {
          await this.prisma.court.update({
            where: { id: courtConfig.id as string },
            data: {
              courtNumber: courtConfig.courtNumber,
              courtName: courtConfig.courtName ?? null,
              direction: courtConfig.direction,
            },
          });
        }
      }

      // Create new courts (those without an id)
      if (courtsToCreate.length > 0) {
        await this.prisma.court.createMany({
          data: courtsToCreate.map((c) => ({
            sessionId: id,
            courtNumber: c.courtNumber,
            courtName: c.courtName || null,
            direction: c.direction || CourtDirection.HORIZONTAL,
            status: 'EMPTY' as const,
          })),
        });
      }
    } else if (
      // Count-only change (no courts array provided): add/remove courts sequentially
      updateSessionDto.numberOfCourts !== undefined &&
      updateSessionDto.numberOfCourts !== existingSession.numberOfCourts
    ) {
      if (updateSessionDto.numberOfCourts > existingSession.numberOfCourts) {
        const newCourts: Array<{
          sessionId: string;
          courtNumber: number;
          courtName: null;
          direction: CourtDirection;
          status: 'EMPTY';
        }> = [];
        for (
          let i = existingSession.numberOfCourts + 1;
          i <= updateSessionDto.numberOfCourts;
          i++
        ) {
          newCourts.push({
            sessionId: id,
            courtNumber: i,
            courtName: null,
            direction: CourtDirection.HORIZONTAL,
            status: 'EMPTY' as const,
          });
        }
        await this.prisma.court.createMany({ data: newCourts });
      } else if (
        updateSessionDto.numberOfCourts < existingSession.numberOfCourts
      ) {
        await this.prisma.court.deleteMany({
          where: {
            sessionId: id,
            courtNumber: { gt: updateSessionDto.numberOfCourts },
            status: 'EMPTY',
          },
        });
      }
    }
  }
}
