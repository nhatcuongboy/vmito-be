import { Prisma } from '@prisma/client';
import { PLAYER_PUBLIC_OMIT } from '../tournaments/public-contacts';

/**
 * A registration with its player, or its pair and members ordered by position,
 * leaving the given player fields out.
 */
export const rosterIncludeWithout = <
  const TOmit extends Prisma.TournamentPlayerOmit,
>(
  omit: TOmit
) =>
  ({
    player: { omit },
    pair: {
      include: {
        members: {
          include: { player: { omit } },
          orderBy: { position: 'asc' },
        },
      },
    },
  }) as const satisfies Prisma.CategoryRegistrationInclude;

/** The roster without contact details, safe for public reads. */
export const REGISTRATION_ROSTER_INCLUDE =
  rosterIncludeWithout(PLAYER_PUBLIC_OMIT);

/** Match participants, each with its registration roster. */
export const PARTICIPANTS_WITH_ROSTER = {
  include: { categoryRegistration: { include: REGISTRATION_ROSTER_INCLUDE } },
} satisfies Prisma.CategoryMatchInclude['participants'];
