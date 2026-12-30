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
 * A player row without the code that opens that player's own page. The keys
 * stay, emptied, for released app versions and the web client.
 */
export const hidePlayerCode = <T extends object>(
  player: T
): T & { joinCode: string } => ({
  ...player,
  joinCode: '',
  ...('qrCodeData' in player ? { qrCodeData: null } : {}),
});

/** The same, also without the contact number. */
export const hidePlayerContact = <T extends object>(player: T) => ({
  ...hidePlayerCode(player),
  phone: null,
});

/**
 * Hides the codes a caller has no use for: whoever runs the session sees them
 * all, a player sees their own and those of the guests they registered.
 */
export const hideOtherPlayerCodes = <T extends IOwnedPlayer>(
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
          : hidePlayerCode(player)
      );
