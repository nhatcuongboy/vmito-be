import { Prisma } from '@prisma/client';

/** A registration with its player, or its pair and members ordered by position. */
export const REGISTRATION_ROSTER_INCLUDE = {
  player: true,
  pair: {
    include: {
      members: {
        include: { player: true },
        orderBy: { position: 'asc' },
      },
    },
  },
} satisfies Prisma.CategoryRegistrationInclude;

/** Match participants, each with its registration roster. */
export const PARTICIPANTS_WITH_ROSTER = {
  include: { categoryRegistration: { include: REGISTRATION_ROSTER_INCLUDE } },
} satisfies Prisma.CategoryMatchInclude['participants'];
