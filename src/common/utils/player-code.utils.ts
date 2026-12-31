/** The signed-in caller, when there is one. */
export interface IPlayerViewer {
  userId: string;
  role?: string;
}

interface IOwnedPlayer {
  userId?: string | null;
  createdByUserId?: string | null;
}

/**
 * A player row without the code that opens that player's own page and without
 * their phone number. The keys stay, emptied, for released app versions and the
 * web client; `phone` is not added to rows that never loaded it.
 */
export const hidePlayerContact = <T extends object>(
  player: T
): T & { joinCode: string } => ({
  ...player,
  joinCode: '',
  ...('qrCodeData' in player ? { qrCodeData: null } : {}),
  ...('phone' in player ? { phone: null } : {}),
});

/**
 * A row without the `phone` key. Edit forms send back what they were given, so
 * where only managers get phones the key has to be missing, not null.
 */
export const withoutPhone = <T extends { phone?: string | null }>(
  player: T
): Omit<T, 'phone'> & { phone?: string | null } => {
  const { phone: _phone, ...rest } = player;
  return rest;
};

/**
 * Hides the codes and phone numbers a caller has no use for: whoever runs the
 * session sees them all, a player sees their own and those of the guests they
 * registered.
 */
export const hideOtherPlayerContacts = <T extends IOwnedPlayer>(
  players: T[],
  viewer: IPlayerViewer | undefined,
  canManage: boolean
): T[] =>
  canManage
    ? players
    : players.map((player) =>
        viewer &&
        (player.userId === viewer.userId ||
          player.createdByUserId === viewer.userId)
          ? player
          : hidePlayerContact(player)
      );
