import { Prisma, SportType } from '@prisma/client';

/** Prisma select for a user's per-sport levels; pair it with `level: true`. */
export const SPORT_LEVELS_SELECT = {
  select: { sport: true, level: true },
} satisfies Prisma.User$sportLevelsArgs;

export interface SportLevelSource {
  level: number | null;
  sportLevels?: { sport: SportType; level: number }[];
}

/**
 * The level a user plays `sport` at: their level for that sport, else their
 * general level. Installed apps only ever write the general one.
 */
export const levelForSport = (
  user: SportLevelSource | null | undefined,
  sport: SportType | null | undefined
): number | null =>
  user?.sportLevels?.find((entry) => entry.sport === sport)?.level ??
  user?.level ??
  null;
