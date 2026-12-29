import { Injectable } from '@nestjs/common';
import { RandomIndex, secureIndex } from '../../common/utils/draw-random';
import { VN_UTC_OFFSET } from '../../common/utils/vn-time.utils';
import { drawCourts } from './court-draw';

// Time-slot dates/times from the client are wall-clock values in Vietnam local
// time (e.g. date "2026-07-04" + startTime "08:00" means 08:00 in Hanoi). The
// rest of the app stores instants in UTC and renders them in the viewer's
// timezone, so we anchor these wall-clock strings to UTC+7 here — matching
// the AI schedule-import path (VN_UTC_OFFSET in common/utils/vn-time.utils).
// Using a fixed offset (Vietnam has no DST) keeps the result independent of the
// server's own timezone, unlike Date.prototype.setHours.

export interface MatchForScheduling {
  id: string;
  categoryId: string;
  round: string;
  matchNumber: number;
  groupId?: string | null;
  startTime?: Date | null;
  courtId?: string | null;
  participantIds: string[]; // categoryRegistrationIds of participants
}

export interface CourtConstraint {
  categories?: string[];
  rounds?: string[];
  groups?: string[];
}

export interface CourtSlotConfig {
  courtId: string;
  constraints?: CourtConstraint | null;
}

export interface TimeSlotConfig {
  date: string; // ISO date "2026-05-10"
  startTime: string; // "09:00"
  endTime: string; // "17:00"
  timeBuffer: number; // minutes
  courts: CourtSlotConfig[];
}

export interface ScheduleGenerationConfig {
  categoryPriorities: string[];
  matchDurations: {
    POOL_PLAY: number;
    PLAYOFFS: number;
  };
  timeSlots: TimeSlotConfig[];
  keepScheduledMatches: boolean;
  /** Pick among equally early courts at random instead of in listed order. */
  randomCourts?: boolean;
}

export interface MatchAssignment {
  matchId: string;
  courtId: string;
  startTime: string; // ISO datetime
  duration: number; // minutes
  endTime: string; // ISO datetime
}

export interface ScheduleConflictResult {
  matchId: string;
  reason: string;
  type: 'COURT_OVERLAP' | 'PARTICIPANT_OVERLAP' | 'NO_AVAILABLE_SLOT';
}

export interface GenerationResult {
  assignments: MatchAssignment[];
  conflicts: ScheduleConflictResult[];
}

interface OccupiedSlot {
  courtId: string;
  start: number; // timestamp
  end: number; // timestamp (including buffer)
  endNoBuffer: number; // timestamp without buffer
  matchId: string;
}

/**
 * Resolve a slot's [start, end) instant window from its Vietnam-local
 * wall-clock date/time strings. Independent of the server timezone.
 */
export function slotWindow(
  slot: Pick<TimeSlotConfig, 'date' | 'startTime' | 'endTime'>
): { start: number; end: number } {
  return {
    start: new Date(
      `${slot.date}T${slot.startTime}:00${VN_UTC_OFFSET}`
    ).getTime(),
    end: new Date(`${slot.date}T${slot.endTime}:00${VN_UTC_OFFSET}`).getTime(),
  };
}

export function matchSatisfiesConstraints(
  match: Pick<MatchForScheduling, 'categoryId' | 'round' | 'groupId'>,
  constraints?: CourtConstraint | null
): boolean {
  if (!constraints) return true;

  // Check category constraint
  if (constraints.categories && constraints.categories.length > 0) {
    if (!constraints.categories.includes(match.categoryId)) {
      return false;
    }
  }

  // Check round constraint
  if (constraints.rounds && constraints.rounds.length > 0) {
    if (!constraints.rounds.includes(match.round)) {
      return false;
    }
  }

  // Check group constraint
  if (constraints.groups && constraints.groups.length > 0) {
    if (match.groupId && !constraints.groups.includes(match.groupId)) {
      return false;
    }
  }

  return true;
}

/** Chooses one of `count` equally early courts. */
type CourtPicker = (count: number) => number;

const firstCourt: CourtPicker = () => 0;
const MAX_RANDOM_TRIES = 20;

@Injectable()
export class ScheduleAlgorithmService {
  generate(
    config: ScheduleGenerationConfig,
    matches: MatchForScheduling[],
    random: RandomIndex = secureIndex
  ): GenerationResult {
    const inOrder = this.placeMatches(config, matches, firstCourt);
    if (!config.randomCourts) return inOrder;

    // Where courts differ in opening hours or reservations, an unlucky pick
    // can take the only court a later match could use. Draw again rather than
    // leave out more matches than the ordinary schedule does.
    let best = this.placeMatches(config, matches, random);
    for (
      let i = 1;
      i < MAX_RANDOM_TRIES && best.conflicts.length > inOrder.conflicts.length;
      i++
    ) {
      const next = this.placeMatches(config, matches, random);
      if (next.conflicts.length < best.conflicts.length) best = next;
    }
    return best.conflicts.length > inOrder.conflicts.length
      ? this.tradeCourts(inOrder, config, matches, random)
      : best;
  }

  /** Shuffle courts between simultaneous matches, keeping every placement. */
  private tradeCourts(
    placed: GenerationResult,
    config: ScheduleGenerationConfig,
    matches: MatchForScheduling[],
    random: RandomIndex
  ): GenerationResult {
    const byId = new Map(matches.map((match) => [match.id, match]));
    const drawn = drawCourts(
      placed.assignments.map((assignment) => ({
        id: assignment.matchId,
        courtId: assignment.courtId,
        venueId: null,
        startTime: new Date(assignment.startTime),
        duration: assignment.duration,
      })),
      (match, courtId) =>
        config.timeSlots.some((slot) => {
          const { start, end } = slotWindow(slot);
          const time = match.startTime.getTime();
          return (
            start <= time &&
            time + match.duration * 60000 <= end &&
            slot.courts.some(
              (court) =>
                court.courtId === courtId &&
                matchSatisfiesConstraints(
                  byId.get(match.id)!,
                  court.constraints
                )
            )
          );
        }),
      random
    );
    const courts = new Map(drawn.map((d) => [d.match.id, d.courtId]));
    return {
      ...placed,
      assignments: placed.assignments.map((assignment) => ({
        ...assignment,
        courtId: courts.get(assignment.matchId) ?? assignment.courtId,
      })),
    };
  }

  private placeMatches(
    config: ScheduleGenerationConfig,
    matches: MatchForScheduling[],
    pickCourt: CourtPicker
  ): GenerationResult {
    const assignments: MatchAssignment[] = [];
    const conflicts: ScheduleConflictResult[] = [];

    // Step 1: Filter matches
    const matchesToSchedule = config.keepScheduledMatches
      ? matches.filter((m) => !m.startTime || !m.courtId)
      : matches;

    // Step 2: Sort by priority
    const sortedMatches = this.sortMatchesByPriority(
      matchesToSchedule,
      config.categoryPriorities
    );

    // Step 3: Build time slot index - represents available windows per court
    const courtOccupancy: OccupiedSlot[] = [];

    // If keepScheduledMatches, pre-populate occupancy with existing scheduled matches
    if (config.keepScheduledMatches) {
      const alreadyScheduled = matches.filter((m) => m.startTime && m.courtId);
      for (const m of alreadyScheduled) {
        const duration = this.getMatchDuration(m, config.matchDurations);
        const startTs = new Date(m.startTime!).getTime();
        const endTs = startTs + duration * 60000;
        courtOccupancy.push({
          courtId: m.courtId!,
          start: startTs,
          end: endTs,
          endNoBuffer: endTs,
          matchId: m.id,
        });
      }
    }

    // Participant schedule tracking
    const participantSchedule = new Map<
      string,
      { start: number; end: number }[]
    >();

    // Pre-populate participant schedules if keeping scheduled matches
    if (config.keepScheduledMatches) {
      const alreadyScheduled = matches.filter((m) => m.startTime && m.courtId);
      for (const m of alreadyScheduled) {
        const duration = this.getMatchDuration(m, config.matchDurations);
        const startTs = new Date(m.startTime!).getTime();
        const endTs = startTs + duration * 60000;
        for (const pid of m.participantIds) {
          if (!participantSchedule.has(pid)) {
            participantSchedule.set(pid, []);
          }
          participantSchedule.get(pid)!.push({ start: startTs, end: endTs });
        }
      }
    }

    // Step 4: Assign each match
    for (const match of sortedMatches) {
      const duration = this.getMatchDuration(match, config.matchDurations);
      const assignment = this.findBestSlot(
        match,
        duration,
        config.timeSlots,
        courtOccupancy,
        participantSchedule,
        pickCourt
      );

      if (assignment) {
        assignments.push(assignment);

        // Update occupancy
        const buffer = this.getBufferForSlot(assignment, config.timeSlots);
        const startTs = new Date(assignment.startTime).getTime();
        const endTs = startTs + duration * 60000;
        const endWithBuffer = endTs + buffer * 60000;

        courtOccupancy.push({
          courtId: assignment.courtId,
          start: startTs,
          end: endWithBuffer,
          endNoBuffer: endTs,
          matchId: match.id,
        });

        // Track participant schedule
        for (const pid of match.participantIds) {
          if (!participantSchedule.has(pid)) {
            participantSchedule.set(pid, []);
          }
          participantSchedule.get(pid)!.push({ start: startTs, end: endTs });
        }
      } else {
        conflicts.push({
          matchId: match.id,
          reason: 'No available time slot found for this match',
          type: 'NO_AVAILABLE_SLOT',
        });
      }
    }

    return { assignments, conflicts };
  }

  private sortMatchesByPriority(
    matches: MatchForScheduling[],
    categoryPriorities: string[]
  ): MatchForScheduling[] {
    const priorityMap = new Map<string, number>();
    categoryPriorities.forEach((catId, idx) => priorityMap.set(catId, idx));

    return [...matches].sort((a, b) => {
      // Primary: Category priority
      const priA = priorityMap.get(a.categoryId) ?? 999;
      const priB = priorityMap.get(b.categoryId) ?? 999;
      if (priA !== priB) return priA - priB;

      // Secondary: pool play first, then playoffs in bracket order
      // (earliest round → Final → 3rd place).
      const ELIM_ROUND_ORDER = [
        'R128',
        'R64',
        'R32',
        'R16',
        'QF',
        'SF',
        'F',
        '3RD',
      ];
      const roundOrder = (round: string) => {
        if (round === 'GROUP') return 0;
        const index = ELIM_ROUND_ORDER.indexOf(round);
        return index === -1 ? 99 : 1 + index;
      };
      const rA = roundOrder(a.round);
      const rB = roundOrder(b.round);
      if (rA !== rB) return rA - rB;

      // Tertiary: Match number
      return a.matchNumber - b.matchNumber;
    });
  }

  private getMatchDuration(
    match: MatchForScheduling,
    durations: { POOL_PLAY: number; PLAYOFFS: number }
  ): number {
    return match.round === 'GROUP' ? durations.POOL_PLAY : durations.PLAYOFFS;
  }

  private getBufferForSlot(
    assignment: MatchAssignment,
    timeSlots: TimeSlotConfig[]
  ): number {
    // Find the time slot whose window actually contains this assignment's
    // start instant. Matching the instant (not a UTC date string) avoids edge
    // cases where a Vietnam-local slot falls on a different UTC calendar day.
    const startTs = new Date(assignment.startTime).getTime();
    const slot = timeSlots.find((ts) => {
      const { start, end } = slotWindow(ts);
      return startTs >= start && startTs < end;
    });
    return slot?.timeBuffer ?? 0;
  }

  private findBestSlot(
    match: MatchForScheduling,
    duration: number,
    timeSlots: TimeSlotConfig[],
    courtOccupancy: OccupiedSlot[],
    participantSchedule: Map<string, { start: number; end: number }[]>,
    pickCourt: CourtPicker
  ): MatchAssignment | null {
    // Build sorted list of candidate windows
    const candidates: {
      courtId: string;
      windowStart: number;
      windowEnd: number;
      buffer: number;
    }[] = [];

    for (const slot of timeSlots) {
      const buffer = slot.timeBuffer;
      const { start: windowStart, end: windowEnd } = slotWindow(slot);

      for (const courtConfig of slot.courts) {
        // Check constraints
        if (!matchSatisfiesConstraints(match, courtConfig.constraints)) {
          continue;
        }

        candidates.push({
          courtId: courtConfig.courtId,
          windowStart,
          windowEnd,
          buffer,
        });
      }
    }

    // Sort candidates by start time
    candidates.sort((a, b) => a.windowStart - b.windowStart);

    // Evaluate every candidate court and pick the one whose earliest feasible
    // start time is globally smallest. This load-balances matches across courts:
    // since empty courts all expose the same earliest start, distinct courts win
    // ties in turn instead of every match piling onto the first court.
    let earliest: MatchAssignment[] = [];
    let earliestStart = Infinity;
    for (const candidate of candidates) {
      const result = this.findAvailableWindow(
        match,
        duration,
        candidate.courtId,
        candidate.windowStart,
        candidate.windowEnd,
        candidate.buffer,
        courtOccupancy,
        participantSchedule
      );

      if (!result) continue;

      const start = new Date(result.startTime).getTime();
      if (start < earliestStart) {
        earliest = [result];
        earliestStart = start;
      } else if (start === earliestStart) {
        earliest.push(result);
      }
    }

    return earliest.length > 0 ? earliest[pickCourt(earliest.length)] : null;
  }

  private findAvailableWindow(
    match: MatchForScheduling,
    duration: number,
    courtId: string,
    windowStart: number,
    windowEnd: number,
    buffer: number,
    courtOccupancy: OccupiedSlot[],
    participantSchedule: Map<string, { start: number; end: number }[]>
  ): MatchAssignment | null {
    const durationMs = duration * 60000;

    // Get all occupied slots for this court, sorted by start
    const courtSlots = courtOccupancy
      .filter((o) => o.courtId === courtId)
      .sort((a, b) => a.start - b.start);

    // Build free windows
    const freeWindows: { start: number; end: number }[] = [];
    let cursor = windowStart;

    for (const occupied of courtSlots) {
      // Only consider occupied slots that overlap with our window
      if (occupied.end <= windowStart || occupied.start >= windowEnd) continue;

      if (cursor < occupied.start) {
        freeWindows.push({
          start: cursor,
          end: Math.min(occupied.start, windowEnd),
        });
      }
      cursor = Math.max(cursor, occupied.end);
    }

    if (cursor < windowEnd) {
      freeWindows.push({ start: cursor, end: windowEnd });
    }

    // Try each free window
    for (const window of freeWindows) {
      if (window.end - window.start < durationMs) continue;

      const startTime = window.start;
      const endTime = startTime + durationMs;

      // Check participant conflicts
      if (
        this.hasParticipantConflict(
          match.participantIds,
          startTime,
          endTime,
          participantSchedule
        )
      ) {
        // Try shifting within this window
        const shifted = this.tryShiftInWindow(
          match,
          duration,
          window.start,
          window.end,
          courtId,
          participantSchedule
        );
        if (shifted) return shifted;
        continue;
      }

      return {
        matchId: match.id,
        courtId,
        startTime: new Date(startTime).toISOString(),
        endTime: new Date(endTime).toISOString(),
        duration,
      };
    }

    return null;
  }

  private tryShiftInWindow(
    match: MatchForScheduling,
    duration: number,
    windowStart: number,
    windowEnd: number,
    courtId: string,
    participantSchedule: Map<string, { start: number; end: number }[]>
  ): MatchAssignment | null {
    const durationMs = duration * 60000;
    const stepMs = 5 * 60000; // Try every 5 minutes

    for (
      let cursor = windowStart;
      cursor + durationMs <= windowEnd;
      cursor += stepMs
    ) {
      if (
        !this.hasParticipantConflict(
          match.participantIds,
          cursor,
          cursor + durationMs,
          participantSchedule
        )
      ) {
        return {
          matchId: match.id,
          courtId,
          startTime: new Date(cursor).toISOString(),
          endTime: new Date(cursor + durationMs).toISOString(),
          duration,
        };
      }
    }

    return null;
  }

  private hasParticipantConflict(
    participantIds: string[],
    startTime: number,
    endTime: number,
    participantSchedule: Map<string, { start: number; end: number }[]>
  ): boolean {
    for (const pid of participantIds) {
      const schedule = participantSchedule.get(pid);
      if (!schedule) continue;

      for (const existing of schedule) {
        if (startTime < existing.end && endTime > existing.start) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Detect conflicts in a set of assignments
   */
  detectConflicts(
    assignments: MatchAssignment[],
    matches: Map<string, MatchForScheduling>
  ): ScheduleConflictResult[] {
    const conflicts: ScheduleConflictResult[] = [];

    // Court overlap detection
    const byCourtId = new Map<string, MatchAssignment[]>();
    for (const a of assignments) {
      if (!byCourtId.has(a.courtId)) byCourtId.set(a.courtId, []);
      byCourtId.get(a.courtId)!.push(a);
    }

    for (const [, courtAssignments] of byCourtId) {
      const sorted = courtAssignments.sort(
        (a, b) =>
          new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
      );
      for (let i = 0; i < sorted.length - 1; i++) {
        const currentEnd = new Date(sorted[i].endTime).getTime();
        const nextStart = new Date(sorted[i + 1].startTime).getTime();
        if (currentEnd > nextStart) {
          conflicts.push({
            matchId: sorted[i + 1].matchId,
            reason: `Court overlap with match ${sorted[i].matchId}`,
            type: 'COURT_OVERLAP',
          });
        }
      }
    }

    // Participant overlap detection
    const allAssignments = assignments.sort(
      (a, b) =>
        new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
    );

    for (let i = 0; i < allAssignments.length; i++) {
      for (let j = i + 1; j < allAssignments.length; j++) {
        const a1 = allAssignments[i];
        const a2 = allAssignments[j];

        const end1 = new Date(a1.endTime).getTime();
        const start2 = new Date(a2.startTime).getTime();

        // No possible overlap with later assignments
        if (end1 <= start2) break;

        const m1 = matches.get(a1.matchId);
        const m2 = matches.get(a2.matchId);

        if (!m1 || !m2) continue;

        // Check shared participants
        const shared = m1.participantIds.filter((pid) =>
          m2.participantIds.includes(pid)
        );
        if (shared.length > 0) {
          conflicts.push({
            matchId: a2.matchId,
            reason: `Participant overlap with match ${a1.matchId}`,
            type: 'PARTICIPANT_OVERLAP',
          });
        }
      }
    }

    return conflicts;
  }
}
