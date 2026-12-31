import { Prisma, SportType } from '@prisma/client';
import { SportLevelDto } from './dto/sport-level.dto';

/**
 * Prisma data for a profile update that lists per-sport levels. Sports that
 * are not listed keep their level. The badminton level is the general one
 * (`User.level`), which installed apps read and write, so it is never stored
 * twice.
 */
export const sportLevelsUpdateData = (
  userId: string,
  entries: SportLevelDto[] | undefined
): Pick<Prisma.UserUpdateInput, 'level' | 'sportLevels'> => {
  if (!entries?.length) return {};
  const general = entries.find((entry) => entry.sport === SportType.BADMINTON);
  const others = entries.filter((entry) => entry.sport !== SportType.BADMINTON);
  const cleared = others.filter((entry) => entry.level === null);
  const kept = others.flatMap(({ sport, level }) =>
    level === null ? [] : [{ sport, level }]
  );
  return {
    ...(general ? { level: general.level } : {}),
    ...(others.length
      ? {
          sportLevels: {
            deleteMany: cleared.map(({ sport }) => ({ sport })),
            upsert: kept.map(({ sport, level }) => ({
              where: { userId_sport: { userId, sport } },
              create: { sport, level },
              update: { level },
            })),
          },
        }
      : {}),
  };
};
