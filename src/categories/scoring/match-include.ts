import { Prisma } from '@prisma/client';
import { PARTICIPANTS_WITH_ROSTER } from '../category-includes';

/**
 * Shared Prisma include for live scoring, so the normalized payload always
 * carries participant names, court, category (+ tournamentId/hostId) and
 * referee. It loads the players' contact details for the referee screens, so
 * only return it to someone who may score the match.
 */
export const MATCH_SCORING_INCLUDE = {
  participants: {
    include: {
      categoryRegistration: {
        include: {
          player: true,
          pair: {
            include: {
              members: {
                include: { player: true },
                orderBy: { position: 'asc' },
              },
            },
          },
        },
      },
    },
  },
  court: true,
  group: true,
  category: {
    select: {
      id: true,
      name: true,
      tournamentId: true,
      type: true,
      teamSize: true,
      matchFormat: true,
      pointsToWin: true,
      winByTwo: true,
      pointCap: true,
      knockoutPointsToWin: true,
      knockoutWinByTwo: true,
      knockoutPointCap: true,
      finalPointsToWin: true,
      finalWinByTwo: true,
      finalPointCap: true,
      tournament: { select: { hostId: true, sportType: true } },
    },
  },
  referee: { select: { id: true, name: true, userId: true } },
} satisfies Prisma.CategoryMatchInclude;

/** The same match without contact details, for public reads. */
export const PUBLIC_MATCH_SCORING_INCLUDE = {
  ...MATCH_SCORING_INCLUDE,
  participants: PARTICIPANTS_WITH_ROSTER,
} satisfies Prisma.CategoryMatchInclude;
