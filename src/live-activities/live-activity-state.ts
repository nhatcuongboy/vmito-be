import { Prisma } from '@prisma/client';
import { parsePreSelectedPlayerIds } from '../courts/court-pre-selection.helper';

/**
 * What the Live Activity shows. This is the `content-state` iOS decodes, so
 * after release it only grows: never rename, retype or remove a field.
 */
export type LiveActivityPhase =
  | 'upcoming'
  | 'waiting'
  | 'next'
  | 'called'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'cancelled';

export interface LiveActivityState {
  v: 1;
  phase: LiveActivityPhase;
  locale: string;
  sessionName: string | null;
  place: string | null;
  /** Epoch seconds: Swift's default `Date` decoding counts from 2001. */
  startsAt: number | null;
  endsAt: number | null;
  /** When the current wait or match began; null in every other phase. */
  since: number | null;
  /** Only a name the host typed. The widget words "Court N" itself. */
  courtName: string | null;
  courtNumber: number | null;
  matchesPlayed: number;
}

export const LIVE_ACTIVITY_SESSION_SELECT = {
  id: true,
  hostId: true,
  name: true,
  status: true,
  startTime: true,
  endTime: true,
  scheduledStartTime: true,
  scheduledEndTime: true,
  location: true,
  customLocationName: true,
  venue: { select: { name: true } },
  courts: {
    select: {
      id: true,
      courtNumber: true,
      courtName: true,
      preSelectedPlayers: true,
      currentMatch: { select: { startTime: true } },
    },
    orderBy: { courtNumber: 'asc' },
  },
} satisfies Prisma.SessionSelect;

export const LIVE_ACTIVITY_PLAYER_SELECT = {
  id: true,
  userId: true,
  status: true,
  waitingSince: true,
  currentCourtId: true,
  matchesPlayed: true,
} satisfies Prisma.PlayerSelect;

export type LiveActivitySession = Prisma.SessionGetPayload<{
  select: typeof LIVE_ACTIVITY_SESSION_SELECT;
}>;
export type LiveActivityPlayer = Prisma.PlayerGetPayload<{
  select: typeof LIVE_ACTIVITY_PLAYER_SELECT;
}>;

type PlayerPart = Pick<
  LiveActivityState,
  'phase' | 'since' | 'courtName' | 'courtNumber'
>;

const LOCALES = ['vi', 'en', 'zh', 'ja', 'ko', 'es'];
const TEXT_LIMIT = 60;

/** Which of two slots of one account matters more to the person. */
const PHASE_RANK: LiveActivityPhase[] = [
  'called',
  'playing',
  'next',
  'waiting',
  'paused',
];

/**
 * The state for one account. The only place that decides a phase.
 *
 * [session] is null once deleted. [players] are the account's approved slots
 * in it, empty once removed.
 */
export function buildLiveActivityState(
  session: LiveActivitySession | null,
  players: LiveActivityPlayer[],
  rawLocale?: string | null
): LiveActivityState {
  const base = {
    v: 1 as const,
    locale: liveActivityLocale(rawLocale),
    sessionName: clip(session?.name),
    place: clip(
      session?.venue?.name || session?.customLocationName || session?.location
    ),
    ...sessionTimes(session),
    since: null,
    courtName: null,
    courtNumber: null,
    matchesPlayed: Math.max(0, ...players.map((p) => p.matchesPlayed)),
  };

  if (!session || session.status === 'CANCELLED' || players.length === 0) {
    return { ...base, phase: 'cancelled' };
  }
  if (session.status === 'FINISHED') return { ...base, phase: 'ended' };
  if (session.status === 'PREPARING') return { ...base, phase: 'upcoming' };

  const [part] = players
    .map((player) => playerPart(session, player))
    .sort((a, b) => PHASE_RANK.indexOf(a.phase) - PHASE_RANK.indexOf(b.phase));
  return { ...base, ...part };
}

export function isFinalPhase(phase: LiveActivityPhase): boolean {
  return phase === 'ended' || phase === 'cancelled';
}

function playerPart(
  session: LiveActivitySession,
  player: LiveActivityPlayer
): PlayerPart {
  const current = session.courts.find((c) => c.id === player.currentCourtId);
  switch (player.status) {
    case 'PLAYING':
      return {
        phase: 'playing',
        since: epoch(current?.currentMatch?.startTime),
        ...courtPart(current),
      };
    case 'READY':
      // Without a court there is nowhere to send the player yet.
      if (current) {
        return { phase: 'called', since: null, ...courtPart(current) };
      }
      break;
    case 'INACTIVE':
    case 'FINISHED':
      return { phase: 'paused', since: null, ...courtPart() };
  }
  const next = session.courts.find((court) =>
    parsePreSelectedPlayerIds(court.preSelectedPlayers).includes(player.id)
  );
  if (next) return { phase: 'next', since: null, ...courtPart(next) };
  return {
    phase: 'waiting',
    since: epoch(player.waitingSince),
    ...courtPart(),
  };
}

function courtPart(court?: LiveActivitySession['courts'][number]) {
  return {
    courtName: clip(court?.courtName),
    courtNumber: court?.courtNumber ?? null,
  };
}

/** Before the start the plan counts; afterwards the actual times do. */
function sessionTimes(session: LiveActivitySession | null) {
  if (!session) return { startsAt: null, endsAt: null };
  const isPreparing = session.status === 'PREPARING';
  const start = isPreparing
    ? (session.scheduledStartTime ?? session.startTime)
    : (session.startTime ?? session.scheduledStartTime);
  const end = isPreparing
    ? (session.scheduledEndTime ?? session.endTime)
    : (session.endTime ?? session.scheduledEndTime);
  return { startsAt: epoch(start), endsAt: epoch(end) };
}

/** The app's own six languages; push copy only has three of them. */
function liveActivityLocale(raw?: string | null): string {
  const language = raw?.trim().toLowerCase().split(/[-_]/)[0];
  if (!language) return 'vi';
  if (language === 'cn') return 'zh';
  return LOCALES.includes(language) ? language : 'en';
}

function epoch(date?: Date | null): number | null {
  return date ? Math.floor(date.getTime() / 1000) : null;
}

/** Counts code points, so an emoji is never cut in half. */
function clip(text?: string | null): string | null {
  const chars = [...(text?.trim() ?? '')];
  if (chars.length === 0) return null;
  if (chars.length <= TEXT_LIMIT) return chars.join('');
  return `${chars.slice(0, TEXT_LIMIT - 1).join('')}…`;
}
