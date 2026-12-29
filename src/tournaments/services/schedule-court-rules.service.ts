import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { GenerateScheduleDto } from '../dto/schedule-generation.dto';
import {
  CourtConstraint,
  matchSatisfiesConstraints,
  slotWindow,
} from './schedule-algorithm.service';

interface RuledMatch {
  categoryId: string;
  round: string;
  groupId: string | null;
  startTime: Date;
}

const isRestricted = (rule?: CourtConstraint | null): boolean =>
  [rule?.categories, rule?.rounds, rule?.groups].some((ids) => ids?.length);

/**
 * Remembers which courts a generated schedule reserved ("court 1 is for
 * finals only"). A generated schedule is dropped once saved, so without this
 * a court redraw could not know about the reservations and would break them.
 */
@Injectable()
export class ScheduleCourtRulesService {
  constructor(private prisma: PrismaService) {}

  /** Schedules without any reserved court store nothing. */
  async save(tournamentId: string, config: GenerateScheduleDto): Promise<void> {
    const hasRules = config.timeSlots.some((slot) =>
      slot.courts.some((court) => isRestricted(court.constraints))
    );
    // Keeping the scheduled matches adds to the schedule, so the reservations
    // those matches were placed under still count.
    if (!config.keepScheduledMatches) await this.clear(tournamentId);
    if (!hasRules) return;

    const known = new Set(
      (
        await this.prisma.tournamentCourt.findMany({
          where: { tournamentId },
          select: { id: true },
        })
      ).map((court) => court.id)
    );
    const settings = {
      categoryPriorities: config.categoryPriorities,
      matchDurations: { ...config.matchDurations },
      keepScheduledMatches: config.keepScheduledMatches,
    };
    const timeSlots = {
      create: config.timeSlots.map((slot) => ({
        date: new Date(slot.date),
        startTime: slot.startTime,
        endTime: slot.endTime,
        timeBuffer: slot.timeBuffer,
        courtSlots: {
          create: slot.courts
            .filter((court) => known.has(court.courtId))
            .map((court) => ({
              courtId: court.courtId,
              constraints: isRestricted(court.constraints)
                ? ({ ...court.constraints } as Prisma.InputJsonObject)
                : undefined,
            })),
        },
      })),
    };
    await this.prisma.scheduleConfiguration.upsert({
      where: { tournamentId },
      create: { tournamentId, ...settings, timeSlots },
      update: { ...settings, timeSlots },
    });
  }

  async clear(tournamentId: string): Promise<void> {
    await this.prisma.scheduleConfiguration.deleteMany({
      where: { tournamentId },
    });
  }

  /** Whether a match may use a court at its start time. */
  async load(
    tournamentId: string
  ): Promise<(match: RuledMatch, courtId: string) => boolean> {
    const config = await this.prisma.scheduleConfiguration.findUnique({
      where: { tournamentId },
      include: { timeSlots: { include: { courtSlots: true } } },
    });
    const slots = (config?.timeSlots ?? []).map((slot) => ({
      ...slotWindow({
        date: slot.date.toISOString().slice(0, 10),
        startTime: slot.startTime,
        endTime: slot.endTime,
      }),
      rules: new Map(
        slot.courtSlots.map((court) => [
          court.courtId,
          court.constraints as CourtConstraint | null,
        ])
      ),
    }));
    return (match, courtId) => {
      const start = match.startTime.getTime();
      const covering = slots.filter(
        (slot) =>
          slot.start <= start && start < slot.end && slot.rules.has(courtId)
      );
      return (
        covering.length === 0 ||
        covering.some((slot) =>
          matchSatisfiesConstraints(match, slot.rules.get(courtId))
        )
      );
    };
  }
}
