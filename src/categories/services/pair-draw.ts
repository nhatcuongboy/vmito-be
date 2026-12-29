import { getLevelRank, LEVELS } from '../../common/constants/level.constants';
import {
  RandomIndex,
  secureIndex,
  shuffled,
} from '../../common/utils/draw-random';

/**
 * Pure pairing rules behind "Trộn cặp". No I/O: the service loads the players
 * and stores the outcome, so every rule about who may play with whom is here.
 */

export const PAIR_DRAW_STRATEGIES = ['BALANCED', 'RANDOM'] as const;
export type PairDrawStrategy = (typeof PAIR_DRAW_STRATEGIES)[number];

export interface DrawPlayer {
  id: string;
  gender: string | null;
  level: number | null;
}

export interface PairDrawOutcome<T extends DrawPlayer> {
  pairs: [T, T][];
  unpaired: T[];
}

/** Display rank, not the id (ids are not in order). Unknown counts as TB. */
function rankOf(player: DrawPlayer): number {
  const known = player.level === null ? undefined : getLevelRank(player.level);
  return known ?? getLevelRank(LEVELS.INTERMEDIATE)!;
}

/**
 * Strongest first. The input is already shuffled and Array.sort is stable, so
 * players of the same level stay in random order.
 */
const strongestFirst = <T extends DrawPlayer>(players: T[]): T[] =>
  [...players].sort((a, b) => rankOf(b) - rankOf(a));

export const canPlayMixed = (player: DrawPlayer): boolean =>
  player.gender === 'MALE' || player.gender === 'FEMALE';

/**
 * Draw pairs of two.
 *
 * - RANDOM: every pairing is equally likely.
 * - BALANCED: the strongest player gets the weakest, and so on inwards, with
 *   players of equal level interchangeable.
 * - `mixed`: one man (position 1) and one woman per pair. Callers must reject
 *   players without a MALE/FEMALE gender first.
 *
 * Whoever sits out is drawn at random before levels are looked at, so a
 * balanced draw never always drops the same player.
 */
export function drawPairs<T extends DrawPlayer>(
  players: T[],
  options: { strategy: PairDrawStrategy; mixed: boolean },
  random: RandomIndex = secureIndex
): PairDrawOutcome<T> {
  const balanced = options.strategy === 'BALANCED';
  const pool = shuffled(players, random);
  const pairs: [T, T][] = [];
  let unpaired: T[];

  if (options.mixed) {
    const men = pool.filter((p) => p.gender === 'MALE');
    const women = pool.filter((p) => p.gender === 'FEMALE');
    const count = Math.min(men.length, women.length);
    unpaired = [...men.slice(count), ...women.slice(count)];
    const first = men.slice(0, count);
    const second = women.slice(0, count);
    const left = balanced ? strongestFirst(first) : first;
    const right = balanced ? strongestFirst(second).reverse() : second;
    left.forEach((man, i) => pairs.push([man, right[i]]));
  } else {
    const count = Math.floor(pool.length / 2);
    unpaired = pool.slice(count * 2);
    const drawn = pool.slice(0, count * 2);
    const ordered = balanced ? strongestFirst(drawn) : drawn;
    for (let i = 0; i < count; i++) {
      pairs.push([ordered[i], ordered[ordered.length - 1 - i]]);
    }
  }

  // Registration order later feeds groups and brackets; without this the
  // strongest player's pair would always be registered first.
  return { pairs: shuffled(pairs, random), unpaired };
}
