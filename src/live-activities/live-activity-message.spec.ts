import {
  buildLiveActivityMessage,
  LiveActivityMessageInput,
  livePriority,
} from './live-activity-message';
import { LiveActivityPhase, LiveActivityState } from './live-activity-state';

const NOW = 1798545600;

const input = (
  phase: LiveActivityPhase,
  over: Partial<LiveActivityMessageInput> = {}
): LiveActivityMessageInput => ({
  fcmToken: 'fcm',
  activityToken: 'activity',
  state: { v: 1, phase, endsAt: NOW + 3600 } as LiveActivityState,
  previousPhase: 'waiting',
  timestamp: NOW,
  ...over,
});

interface Apns {
  payload: { aps: Record<string, unknown> };
}

const apnsOf = (value: LiveActivityMessageInput) =>
  (buildLiveActivityMessage(value) as unknown as { apns: Apns }).apns;

describe('buildLiveActivityMessage', () => {
  it('updates silently with the full state', () => {
    const apns = apnsOf(input('called'));
    expect(apns).toEqual({
      liveActivityToken: 'activity',
      headers: { 'apns-priority': '10' },
      payload: {
        aps: {
          timestamp: NOW,
          event: 'update',
          'content-state': { v: 1, phase: 'called', endsAt: NOW + 3600 },
          'stale-date': NOW + 3600 + 1800,
        },
      },
    });
  });

  it.each([
    ['ended', 15 * 60],
    ['cancelled', 60 * 60],
  ] as const)('ends on %s and leaves it up for %i s', (phase, seconds) => {
    const { aps } = apnsOf(input(phase)).payload;
    expect(aps.event).toBe('end');
    expect(aps['dismissal-date']).toBe(NOW + seconds);
    expect(aps['stale-date']).toBeUndefined();
  });

  it('removes the activity at once when the feature is off', () => {
    const { aps } = apnsOf(input('waiting', { isRetired: true })).payload;
    expect(aps).toMatchObject({ event: 'end', 'dismissal-date': NOW });
  });

  it('omits a stale date that has already passed', () => {
    const late = input('waiting', { timestamp: NOW + 10_000 });
    expect(apnsOf(late).payload.aps['stale-date']).toBeUndefined();
  });

  it.each([
    ['waiting', 'called', '10'],
    ['called', 'waiting', '10'],
    ['called', 'playing', '10'],
    ['upcoming', 'waiting', '10'],
    ['playing', 'waiting', '5'],
    ['waiting', 'next', '5'],
    ['upcoming', 'upcoming', '5'],
    [null, 'waiting', '5'],
    ['waiting', 'ended', '5'],
    ['waiting', 'cancelled', '10'],
  ] as const)('sends %s -> %s at priority %s', (from, to, priority) => {
    expect(livePriority(from, to)).toBe(priority);
  });
});
