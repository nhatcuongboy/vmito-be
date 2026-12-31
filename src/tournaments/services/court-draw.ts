import {
  RandomIndex,
  secureIndex,
  shuffled,
} from '../../common/utils/draw-random';

/** A scheduled, not yet started match whose court may be redrawn. */
export interface DrawableMatch {
  id: string;
  courtId: string;
  venueId: string | null;
  startTime: Date;
  /** Minutes; null when the match was placed by hand without one. */
  duration: number | null;
}

export type CourtAllowed<T> = (match: T, courtId: string) => boolean;

const MAX_TRIES = 1000;

/**
 * Redraw the courts of a saved schedule. Matches only trade courts within a
 * venue and with the same start and duration, so every court stays busy at
 * exactly the times it was: no overlap can appear, and nobody's time changes.
 *
 * Returns the drawn matches with their new court. Matches that have nobody to
 * trade with are left out.
 */
export function drawCourts<T extends DrawableMatch>(
  matches: T[],
  allowed: CourtAllowed<T> = () => true,
  random: RandomIndex = secureIndex
): { match: T; courtId: string }[] {
  const groups = new Map<string, T[]>();
  for (const match of matches) {
    const key = [match.startTime.getTime(), match.duration, match.venueId].join(
      '|'
    );
    groups.set(key, [...(groups.get(key) ?? []), match]);
  }
  // A match may always stay where the host has it.
  const fits: CourtAllowed<T> = (match, courtId) =>
    courtId === match.courtId || allowed(match, courtId);

  return [...groups.values()]
    .filter((group) => canTrade(group, fits))
    .flatMap((group) => {
      const courts = permuteCourts(group, fits, random);
      return group.map((match, i) => ({ match, courtId: courts[i] }));
    });
}

/** Whether any two matches of the group could swap courts. */
function canTrade<T extends DrawableMatch>(
  group: T[],
  fits: CourtAllowed<T>
): boolean {
  return group.some((a) =>
    group.some(
      (b) => a.courtId !== b.courtId && fits(a, b.courtId) && fits(b, a.courtId)
    )
  );
}

function permuteCourts<T extends DrawableMatch>(
  group: T[],
  fits: CourtAllowed<T>,
  random: RandomIndex
): string[] {
  const current = group.map((match) => match.courtId);
  // Shuffling until every court fits keeps each valid result equally likely.
  for (let i = 0; i < MAX_TRIES; i++) {
    const courts = shuffled(current, random);
    if (group.every((match, k) => fits(match, courts[k]))) return courts;
  }
  // Tight restrictions: walk away from the current courts by valid swaps.
  for (let i = 0; i < group.length * 50; i++) {
    const a = random(group.length);
    const b = random(group.length);
    if (fits(group[a], current[b]) && fits(group[b], current[a])) {
      [current[a], current[b]] = [current[b], current[a]];
    }
  }
  return current;
}
