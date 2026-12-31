import { randomInt } from 'crypto';

/** Uniform integer in [0, max). Injectable so a draw can be replayed. */
export type RandomIndex = (max: number) => number;

export const secureIndex: RandomIndex = (max) => randomInt(max);

/** Fisher-Yates on a copy. */
export function shuffled<T>(
  items: T[],
  random: RandomIndex = secureIndex
): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
