import type { Message } from 'firebase-admin/messaging';
import {
  isFinalPhase,
  LiveActivityPhase,
  LiveActivityState,
} from './live-activity-state';

const MINUTE = 60;
/** Matches the 30-minute grace period before a session is auto-finalized. */
const STALE_AFTER_END = 30 * MINUTE;
const ENDED_STAYS_FOR = 15 * MINUTE;
const CANCELLED_STAYS_FOR = 60 * MINUTE;

export interface LiveActivityMessageInput {
  fcmToken: string;
  activityToken: string;
  state: LiveActivityState;
  previousPhase: string | null;
  /** Epoch seconds, strictly later than the previous push. */
  timestamp: number;
  /** The feature was switched off: take the activity away at once. */
  isRetired?: boolean;
}

/**
 * No `alert` and no sound: the ordinary court-call push is the one that makes
 * a noise, so being called never depends on the activity.
 */
export function buildLiveActivityMessage(
  input: LiveActivityMessageInput
): Message {
  const { state, timestamp } = input;
  const isEnd = input.isRetired || isFinalPhase(state.phase);
  const staleDate = state.endsAt ? state.endsAt + STALE_AFTER_END : null;

  return {
    token: input.fcmToken,
    apns: {
      liveActivityToken: input.activityToken,
      headers: {
        'apns-priority': livePriority(input.previousPhase, state.phase),
      },
      payload: {
        aps: {
          timestamp,
          event: isEnd ? 'end' : 'update',
          'content-state': state,
          ...(isEnd
            ? { 'dismissal-date': dismissalDate(input) }
            : staleDate && staleDate > timestamp
              ? { 'stale-date': staleDate }
              : {}),
        },
      },
    },
  };
}

/** iOS limits priority-10 updates, so only what the player acts on gets one. */
export function livePriority(
  previous: string | null,
  phase: LiveActivityPhase
): '5' | '10' {
  if (phase === 'called' || phase === 'playing' || phase === 'cancelled') {
    return '10';
  }
  if (phase === 'ended') return '5';
  // A withdrawn call, or the session starting.
  if (previous === 'called') return '10';
  return previous === 'upcoming' && phase !== 'upcoming' ? '10' : '5';
}

function dismissalDate(input: LiveActivityMessageInput): number {
  if (input.isRetired) return input.timestamp;
  return (
    input.timestamp +
    (input.state.phase === 'ended' ? ENDED_STAYS_FOR : CANCELLED_STAYS_FOR)
  );
}
