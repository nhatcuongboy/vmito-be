import {
  buildLiveActivityState,
  LiveActivityPlayer,
  LiveActivitySession,
} from './live-activity-state';

const at = (iso: string) => new Date(iso);
const seconds = (iso: string) => Date.parse(iso) / 1000;

const session = (over: Partial<LiveActivitySession> = {}) =>
  ({
    id: 's1',
    hostId: 'host',
    name: 'Kèo tối thứ 3',
    status: 'IN_PROGRESS',
    startTime: at('2026-12-30T12:05:00Z'),
    endTime: at('2026-12-30T14:05:00Z'),
    scheduledStartTime: at('2026-12-30T12:00:00Z'),
    scheduledEndTime: at('2026-12-30T14:00:00Z'),
    location: null,
    customLocationName: null,
    venue: { name: 'Sân Viettel' },
    courts: [
      {
        id: 'c3',
        courtNumber: 3,
        courtName: null,
        preSelectedPlayers: null,
        currentMatch: { startTime: at('2026-12-30T12:30:00Z') },
      },
    ],
    ...over,
  }) as LiveActivitySession;

const player = (
  over: Partial<LiveActivityPlayer> = {}
): LiveActivityPlayer => ({
  id: 'p1',
  userId: 'u1',
  status: 'WAITING',
  waitingSince: at('2026-12-30T12:10:00Z'),
  currentCourtId: null,
  matchesPlayed: 2,
  ...over,
});

describe('buildLiveActivityState', () => {
  it('shows a running wait', () => {
    expect(buildLiveActivityState(session(), [player()], 'vi')).toEqual({
      v: 1,
      phase: 'waiting',
      locale: 'vi',
      sessionName: 'Kèo tối thứ 3',
      place: 'Sân Viettel',
      startsAt: seconds('2026-12-30T12:05:00Z'),
      endsAt: seconds('2026-12-30T14:05:00Z'),
      since: seconds('2026-12-30T12:10:00Z'),
      courtName: null,
      courtNumber: null,
      matchesPlayed: 2,
    });
  });

  it('calls a ready player to the court', () => {
    const state = buildLiveActivityState(session(), [
      player({ status: 'READY', currentCourtId: 'c3' }),
    ]);
    expect(state).toMatchObject({
      phase: 'called',
      courtNumber: 3,
      since: null,
    });
  });

  it('counts from the match start while playing', () => {
    const state = buildLiveActivityState(session(), [
      player({ status: 'PLAYING', currentCourtId: 'c3', waitingSince: null }),
    ]);
    expect(state).toMatchObject({
      phase: 'playing',
      since: seconds('2026-12-30T12:30:00Z'),
    });
  });

  it.each([
    ['json', [{ playerId: 'p1', position: 0 }]],
    ['a json string', JSON.stringify([{ playerId: 'p1', position: 0 }])],
  ])('marks a pre-selected player as next (%s)', (_, preSelectedPlayers) => {
    const courts = [{ ...session().courts[0], preSelectedPlayers }];
    expect(
      buildLiveActivityState(session({ courts }), [player()])
    ).toMatchObject({ phase: 'next', courtNumber: 3, since: null });
  });

  it.each([
    ['PREPARING', 'upcoming'],
    ['FINISHED', 'ended'],
    ['CANCELLED', 'cancelled'],
  ] as const)('maps a %s session to %s', (status, phase) => {
    expect(buildLiveActivityState(session({ status }), [player()]).phase).toBe(
      phase
    );
  });

  it('uses the planned times before the start', () => {
    expect(
      buildLiveActivityState(session({ status: 'PREPARING' }), [player()])
        .startsAt
    ).toBe(seconds('2026-12-30T12:00:00Z'));
  });

  it('is cancelled once the session or the player is gone', () => {
    expect(buildLiveActivityState(null, [])).toMatchObject({
      phase: 'cancelled',
      sessionName: null,
      matchesPlayed: 0,
    });
    expect(buildLiveActivityState(session(), []).phase).toBe('cancelled');
  });

  it('pauses a player who is not checked in', () => {
    expect(
      buildLiveActivityState(session(), [player({ status: 'INACTIVE' })]).phase
    ).toBe('paused');
  });

  it('shows the most pressing slot when an account has two', () => {
    const state = buildLiveActivityState(session(), [
      player(),
      player({ id: 'p2', status: 'READY', currentCourtId: 'c3' }),
    ]);
    expect(state.phase).toBe('called');
  });

  it.each([
    [undefined, 'vi'],
    ['en-US', 'en'],
    ['cn', 'zh'],
    ['ja', 'ja'],
    ['fr', 'en'],
  ])('maps locale %s to %s', (raw, locale) => {
    expect(buildLiveActivityState(session(), [player()], raw).locale).toBe(
      locale
    );
  });

  it('cuts long names without splitting an emoji', () => {
    const { sessionName } = buildLiveActivityState(
      session({ name: '🏸'.repeat(80) }),
      [player()]
    );
    expect([...sessionName!]).toHaveLength(60);
    expect(sessionName).toBe('🏸'.repeat(59) + '…');
  });
});
