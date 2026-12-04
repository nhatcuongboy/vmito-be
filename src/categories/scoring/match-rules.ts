import { CategoryType, MatchFormat, Prisma, SportType } from '@prisma/client';
import { getTournamentSportProfile } from '../../tournaments/sport-profiles';
import {
  MatchFormatValue,
  PointLogEntry,
  ScoringRules,
  ScoringSet,
  Side,
} from './badminton-scoring';

/**
 * Pure per-match scoring context: doubles detection, the effective match
 * format and per-stage scoring rules, and tolerant parsing of the persisted
 * `sets` / `pointLog` JSON. Shared by live scoring and the match lifecycle.
 */

export const DOUBLES_TYPES: CategoryType[] = [
  'MENS_DOUBLE',
  'WOMENS_DOUBLE',
  'MIXED_DOUBLE',
];

type TScoringStage = 'GROUP' | 'KNOCKOUT' | 'FINAL';

/**
 * Map a CategoryMatch.round label to its scoring stage.
 * - 'GROUP' (round-robin pool) → GROUP
 * - 'F' (final) and 'GF'/'GF2' (double-elim grand final) → FINAL
 * - everything else (R128/R64/R32/R16/QF/SF/3RD, UB-x/LB-x) → KNOCKOUT
 */
const stageOfRound = (round: string): TScoringStage => {
  if (round === 'GROUP') return 'GROUP';
  if (round === 'F' || round === 'GF' || round === 'GF2') return 'FINAL';
  return 'KNOCKOUT';
};

export function isDoublesMatch(match: {
  category: { type: CategoryType };
  participants: Array<{
    categoryRegistration?: { pair?: unknown } | null;
  }>;
}): boolean {
  if (DOUBLES_TYPES.includes(match.category.type)) return true;
  return match.participants.some((p) => p.categoryRegistration?.pair != null);
}

/**
 * Whether a match should track pickleball serve state: only PICKLEBALL
 * doubles. Badminton and pickleball singles never carry serve state.
 */
export function isPickleballDoubles(match: {
  category: {
    type: CategoryType;
    tournament?: { sportType?: SportType | null } | null;
  };
  participants: Array<{
    categoryRegistration?: { pair?: unknown } | null;
  }>;
}): boolean {
  if (match.category.tournament?.sportType !== SportType.PICKLEBALL) {
    return false;
  }
  return isDoublesMatch(match);
}

export function matchFormatOf(match: {
  matchFormat: MatchFormat | null;
  category: {
    matchFormat: MatchFormat | null;
    tournament?: { sportType?: SportType | null } | null;
  };
}): MatchFormatValue {
  const fallback = getTournamentSportProfile(
    match.category.tournament?.sportType
  ).defaultScoring.matchFormat;
  return (match.matchFormat ??
    match.category.matchFormat ??
    fallback) as MatchFormatValue;
}

/**
 * Resolve the per-set scoring rules for a match. Match-level overrides win
 * first; otherwise the category's per-stage override for the match's round
 * applies (final → knockout → base), with the base column as the ultimate
 * fallback (which itself defaults to BWF rules at the column level).
 */
export function scoringRulesOf(match: {
  round: string;
  pointsToWin: number | null;
  winByTwo: boolean | null;
  pointCap: number | null;
  category: {
    pointsToWin: number;
    winByTwo: boolean;
    pointCap: number | null;
    knockoutPointsToWin: number | null;
    knockoutWinByTwo: boolean | null;
    knockoutPointCap: number | null;
    finalPointsToWin: number | null;
    finalWinByTwo: boolean | null;
    finalPointCap: number | null;
    tournament?: { sportType?: SportType | null } | null;
  };
}): ScoringRules {
  const stage = stageOfRound(match.round);
  const cat = match.category;
  const fallback = getTournamentSportProfile(
    cat.tournament?.sportType
  ).defaultScoring;

  const resolvePoints = (): number => {
    if (stage === 'FINAL') {
      return (
        cat.finalPointsToWin ??
        cat.knockoutPointsToWin ??
        cat.pointsToWin ??
        fallback.pointsToWin
      );
    }
    if (stage === 'KNOCKOUT') {
      return cat.knockoutPointsToWin ?? cat.pointsToWin ?? fallback.pointsToWin;
    }
    return cat.pointsToWin ?? fallback.pointsToWin;
  };

  const resolveWinByTwo = (): boolean => {
    if (stage === 'FINAL') {
      return (
        cat.finalWinByTwo ??
        cat.knockoutWinByTwo ??
        cat.winByTwo ??
        fallback.winByTwo
      );
    }
    if (stage === 'KNOCKOUT') {
      return cat.knockoutWinByTwo ?? cat.winByTwo ?? fallback.winByTwo;
    }
    return cat.winByTwo ?? fallback.winByTwo;
  };

  const resolveCap = (): number | null => {
    if (stage === 'FINAL') {
      if (cat.finalPointCap !== null) return cat.finalPointCap;
      if (cat.knockoutPointCap !== null) return cat.knockoutPointCap;
      return cat.pointCap !== undefined ? cat.pointCap : fallback.pointCap;
    }
    if (stage === 'KNOCKOUT') {
      return cat.knockoutPointCap !== null
        ? cat.knockoutPointCap
        : cat.pointCap !== undefined
          ? cat.pointCap
          : fallback.pointCap;
    }
    return cat.pointCap !== undefined ? cat.pointCap : fallback.pointCap;
  };

  return {
    pointsToWin: match.pointsToWin ?? resolvePoints(),
    winByTwo: match.winByTwo ?? resolveWinByTwo(),
    pointCap:
      match.pointCap !== null && match.pointCap !== undefined
        ? match.pointCap
        : resolveCap(),
  };
}

export function parseSets(raw: Prisma.JsonValue | undefined): ScoringSet[] {
  if (!Array.isArray(raw)) return [];
  const result: ScoringSet[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const s = item as Record<string, unknown>;
    const set: ScoringSet = {
      setNumber: Number(s.setNumber) || 0,
      player1Score: Number(s.player1Score) || 0,
      player2Score: Number(s.player2Score) || 0,
    };
    if (s.player3Score !== undefined) {
      set.player3Score = Number(s.player3Score) || 0;
    }
    if (s.player4Score !== undefined) {
      set.player4Score = Number(s.player4Score) || 0;
    }
    result.push(set);
  }
  return result;
}

export function parsePointLog(
  raw: Prisma.JsonValue | undefined
): PointLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const result: PointLogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const e = item as Record<string, unknown>;
    if (e.side !== 1 && e.side !== 2) continue;
    result.push({
      side: e.side as Side,
      setNumber: Number(e.setNumber) || 1,
    });
  }
  return result;
}
