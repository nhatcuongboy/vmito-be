import type { Prisma } from '@prisma/client';

/** Contact details kept out of public tournament, category and match reads. */
export const PLAYER_PUBLIC_OMIT = {
  email: true,
  phone: true,
} as const satisfies Prisma.TournamentPlayerOmit;

export const UMPIRE_PUBLIC_OMIT = {
  email: true,
  phone: true,
} as const satisfies Prisma.TournamentUmpireOmit;

/** The signed-in caller, when there is one. */
export interface ITournamentViewer {
  userId: string;
  role?: string;
}

interface IContactRow {
  userId: string | null;
  email: string | null;
  phone: string | null;
}

/**
 * A player row as `viewer` may see it: whoever manages the participants sees
 * every contact, a player sees their own. The keys stay, emptied, because the
 * same endpoint fills the organizer's edit form.
 */
export const withVisibleContacts = <T extends IContactRow>(
  player: T,
  viewer: ITournamentViewer | undefined,
  canManage: boolean
): T =>
  canManage || (!!viewer && player.userId === viewer.userId)
    ? player
    : { ...player, email: null, phone: null };
