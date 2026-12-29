import { CategoryFormat } from '@prisma/client';
import { buildBracketSlots } from './bracket-layout';
import {
  RandomIndex,
  secureIndex,
  shuffled,
} from '../../common/utils/draw-random';

/**
 * Pure rules behind the pool draw and "Ngẫu nhiên" bracket seeding. No I/O.
 */

/**
 * Deal teams into `groupCount` groups whose sizes differ by at most one, the
 * first groups being the larger ones (as in the pool editor).
 *
 * With `seeded`, `teamIds` is strongest first and is cut into pots of one team
 * per group; each pot is drawn separately, so seeds 1..groupCount always land
 * in different groups.
 */
export function drawGroups(
  teamIds: string[],
  groupCount: number,
  options: { seeded: boolean },
  random: RandomIndex = secureIndex
): string[][] {
  const potSize = options.seeded ? groupCount : teamIds.length;
  const groups: string[][] = Array.from({ length: groupCount }, () => []);
  for (let start = 0; start < teamIds.length; start += potSize) {
    shuffled(teamIds.slice(start, start + potSize), random).forEach((id, i) =>
      groups[i % groupCount].push(id)
    );
  }
  return groups;
}

export interface BracketEntrant {
  id: string;
  /** Group the team came from; null without a group stage. */
  group: number | null;
}

/**
 * Enough to hit a clash-free draw in practice (4 groups of 4 qualifiers needs
 * about ten tries, 2 groups of 8 about fifty).
 */
const MAX_BRACKET_TRIES = 2000;

/**
 * Random seed order for a bracket. Draws again while two teams from the same
 * group would meet in round one, which keeps every clash-free bracket equally
 * likely; when none turns up, the draw with the fewest clashes wins.
 */
export function drawBracketOrder(
  entrants: BracketEntrant[],
  random: RandomIndex = secureIndex
): string[] {
  const groupOf = new Map(entrants.map((e) => [e.id, e.group]));
  const ids = entrants.map((e) => e.id);
  const clashes = (order: string[]) => {
    const { slots } = buildBracketSlots(order);
    let count = 0;
    for (let i = 0; i < slots.length; i += 2) {
      const [a, b] = [slots[i], slots[i + 1]];
      if (!a || !b) continue;
      const group = groupOf.get(a);
      if (group !== null && group === groupOf.get(b)) count++;
    }
    return count;
  };

  // With one group every meeting is a "clash", so there is nothing to avoid.
  const canAvoid = new Set(entrants.map((e) => e.group)).size > 1;
  let best = shuffled(ids, random);
  let fewest = canAvoid ? clashes(best) : 0;
  for (let i = 1; fewest > 0 && i < MAX_BRACKET_TRIES; i++) {
    const order = shuffled(ids, random);
    const count = clashes(order);
    if (count < fewest) [best, fewest] = [order, count];
  }
  return best;
}

/**
 * Whether the format wizard's seeding method is "random". The playoffs of a
 * group-stage category keep it under their own key.
 */
export function isRandomSeeding(category: {
  format: CategoryFormat | null;
  formatConfig: unknown;
}): boolean {
  const config = category.formatConfig as Record<string, unknown> | null;
  const key =
    category.format === CategoryFormat.ROUND_ROBIN_TO_SE
      ? 'eliminationSeedingMethod'
      : 'seedingMethod';
  return config?.[key] === 'random';
}

/** Seeds of a direct knockout: registration order, or drawn at random. */
export function directSeedOrder(
  category: Parameters<typeof isRandomSeeding>[0],
  registrationIds: string[]
): string[] {
  if (!isRandomSeeding(category)) return registrationIds;
  return drawBracketOrder(registrationIds.map((id) => ({ id, group: null })));
}

/**
 * Shuffle group qualifiers, listed as collectGroupQualifiers does: every group
 * once per rank. The null placeholders of short groups only hold a seed's
 * place, so they are dropped and become ordinary BYEs.
 */
export function drawQualifierOrder(
  qualifiers: (string | null)[],
  groupCount: number
): string[] {
  return drawBracketOrder(
    qualifiers.flatMap((id, index) =>
      id === null ? [] : [{ id, group: index % groupCount }]
    )
  );
}
