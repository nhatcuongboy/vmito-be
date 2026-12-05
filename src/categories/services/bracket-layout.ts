import { MatchFormat } from '@prisma/client';

/**
 * Pure bracket-layout rules shared by single- and double-elimination
 * generation, shell creation and winner advancement. No I/O here, so every
 * rule is unit-tested directly (bracket-layout.spec.ts).
 */

/**
 * Interactive-transaction limits for bracket writes. A large bracket is
 * dozens of sequential round-trips, well past Prisma's 5s default.
 */
export const BRACKET_TRANSACTION_OPTIONS = { timeout: 60000, maxWait: 10000 };

/** Single-elimination rounds, earliest first. */
export function getRoundOrder(): string[] {
  return ['R128', 'R64', 'R32', 'R16', 'QF', 'SF', 'F'];
}

export function nextPowerOf2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

export function generateStandardSeeding(bracketSize: number): number[] {
  let seeds = [1];
  while (seeds.length < bracketSize) {
    const newSeeds: number[] = [];
    const sumNeeded = seeds.length * 2 + 1;
    for (const seed of seeds) {
      newSeeds.push(seed);
      newSeeds.push(sumNeeded - seed);
    }
    seeds = newSeeds;
  }
  return seeds;
}

export function determineRoundNames(totalRounds: number): string[] {
  // Ordered first round → Final, so names[0] is the earliest round (most
  // matches, where the advancing teams play) and names[last] is the Final.
  const names: string[] = [];
  for (let i = totalRounds - 1; i >= 0; i--) {
    const matchesInRound = Math.pow(2, i);
    if (matchesInRound === 1) names.push('F');
    else if (matchesInRound === 2) names.push('SF');
    else if (matchesInRound === 4) names.push('QF');
    else names.push(`R${matchesInRound * 2}`);
  }
  return names;
}

// Build the per-round match-format resolver (honours formatConfig.roundFormats).
export function buildFormatForRound(
  category: {
    eliminationMatchFormat?: unknown;
    matchFormat?: unknown;
    formatConfig?: unknown;
  } | null
): (round: string) => MatchFormat {
  const bracketMatchFormat = (category?.eliminationMatchFormat ??
    category?.matchFormat) as MatchFormat;
  const VALID_MATCH_FORMATS = new Set(['BEST_OF_1', 'BEST_OF_3', 'BEST_OF_5']);
  const roundFormats =
    (
      category?.formatConfig as {
        roundFormats?: Record<string, string>;
      } | null
    )?.roundFormats ?? {};
  return (round: string): MatchFormat => {
    const override = roundFormats[round];
    const value =
      override && VALID_MATCH_FORMATS.has(override)
        ? override
        : bracketMatchFormat;
    return value as MatchFormat;
  };
}

/**
 * Interleave group qualifiers: all #1s first (in group order), then all #2s,
 * etc. Insert a null placeholder when a group has no team for the current rank
 * (e.g. a short group). Keeping the slot preserves the seed alignment of the
 * remaining qualifiers — dropping it would shift every later team up one seed,
 * placing real qualifiers into the wrong matchup and turning their intended
 * slot into a phantom BYE (which then auto-finishes the match).
 */
export function collectGroupQualifiers(
  groupStandings: Array<{
    standings: Array<{ categoryRegistrationId: string }>;
  }>,
  winnersPerGroup: number
): (string | null)[] {
  const qualifiers: (string | null)[] = [];
  for (let rank = 0; rank < winnersPerGroup; rank++) {
    for (const { standings } of groupStandings) {
      qualifiers.push(standings[rank]?.categoryRegistrationId ?? null);
    }
  }
  return qualifiers;
}

export interface BracketSlots {
  bracketSize: number;
  totalRounds: number;
  /** First round → Final (see determineRoundNames). */
  roundNames: string[];
  /** First-round bracket positions; null is a BYE. */
  slots: (string | null)[];
}

/**
 * Seed entrants (entrant i carries seed i+1) into first-round bracket
 * positions. seedOrder[pos] is the seed that belongs at position `pos`, which
 * spreads the top seeds across the bracket — e.g. group winners collected as
 * [1st A, 1st B, 2nd A, 2nd B] produce the cross-pool matchups (1st A vs 2nd B)
 * and (1st B vs 2nd A) instead of same-pool ones. A null entrant (missing
 * qualifier for that seed) leaves its slot empty: a genuine BYE at that exact
 * position.
 */
export function buildBracketSlots(entrants: (string | null)[]): BracketSlots {
  const n = entrants.length;
  const bracketSize = nextPowerOf2(n);
  const totalRounds = Math.log2(bracketSize);
  const seedOrder = generateStandardSeeding(bracketSize);
  const slots: (string | null)[] = (
    new Array(bracketSize) as (string | null)[]
  ).fill(null);
  for (let pos = 0; pos < bracketSize; pos++) {
    const seed = seedOrder[pos];
    slots[pos] = seed <= n ? (entrants[seed - 1] ?? null) : null;
  }
  return {
    bracketSize,
    totalRounds,
    roundNames: determineRoundNames(totalRounds),
    slots,
  };
}
