import { Prisma } from '@prisma/client';

/** What `teamName` needs from a registration. */
export const TEAM_NAME_SELECT = {
  id: true,
  player: { select: { name: true } },
  pair: {
    select: {
      name: true,
      members: {
        select: { player: { select: { name: true } } },
        orderBy: { position: 'asc' },
      },
    },
  },
} satisfies Prisma.CategoryRegistrationSelect;

/** Player name, team name, or the members of an unnamed team. */
export const teamName = ({
  player,
  pair,
}: Prisma.CategoryRegistrationGetPayload<{
  select: typeof TEAM_NAME_SELECT;
}>): string =>
  player?.name ??
  pair?.name ??
  pair?.members.map((member) => member.player.name).join(' & ') ??
  '';
