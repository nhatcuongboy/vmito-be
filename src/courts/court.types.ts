/** What a court call needs to know about the court being called to. */
export interface CallableCourt {
  id: string;
  sessionId: string;
  hostId: string;
  sessionName: string;
  courtName: string | null;
  courtNumber: number;
}

export interface PreSelectedPlayerInfo {
  playerId: string;
  position: number;
  player?: {
    id: string;
    playerNumber: number;
    name: string | null;
    gender: string | null;
    level: number | null;
    levelDescription: string | null;
    status: string;
    currentWaitTime: number;
    totalWaitTime: number;
    matchesPlayed: number;
  };
}
