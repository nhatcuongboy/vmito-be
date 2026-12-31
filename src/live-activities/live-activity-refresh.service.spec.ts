import { LiveActivityRefreshService } from './live-activity-refresh.service';

interface SentMessage {
  apns: { payload: { aps: { event: string; timestamp: number } } };
}
interface SavedRow {
  where: object;
  data: { lastPhase: string; lastStateHash: string; status?: string };
}

describe('LiveActivityRefreshService', () => {
  const activity = {
    id: 'a1',
    userId: 'u1',
    sessionId: 's1',
    deviceId: 'd1',
    pushToken: 'tok',
    status: 'ACTIVE',
    lastPhase: null as string | null,
    lastStateHash: null as string | null,
    lastSentAt: null as Date | null,
  };
  const session = { id: 's1', name: 'Kèo', status: 'IN_PROGRESS', courts: [] };
  const player = {
    id: 'p1',
    userId: 'u1',
    status: 'WAITING',
    waitingSince: null,
    currentCourtId: null,
    matchesPlayed: 0,
  };
  const device = { userId: 'u1', deviceId: 'd1', token: 'fcm', locale: 'vi' };

  const setup = (over: {
    activity?: Partial<typeof activity>;
    session?: object | null;
    device?: Partial<typeof device>;
    flag?: boolean;
    result?: string;
  }) => {
    const update = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      liveActivity: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ ...activity, ...over.activity }]),
        updateMany: update,
      },
      session: {
        findUnique: jest
          .fn()
          .mockResolvedValue(
            over.session === undefined ? session : over.session
          ),
      },
      player: { findMany: jest.fn().mockResolvedValue([player]) },
      notificationDevice: {
        findMany: jest.fn().mockResolvedValue([{ ...device, ...over.device }]),
      },
    };
    const send = jest.fn().mockResolvedValue([over.result ?? 'SENT']);
    const service = new LiveActivityRefreshService(
      prisma as never,
      { isEnabled: jest.fn().mockResolvedValue(over.flag ?? true) } as never,
      { isConfigured: true, send } as never
    );
    const aps = () =>
      (send.mock.calls as [SentMessage[]][])[0][0][0].apns.payload.aps;
    const saved = () => (update.mock.calls as [SavedRow][])[0][0];
    return { service, send, update, aps, saved };
  };

  it('sends a new state once and remembers it', async () => {
    const first = setup({});
    await first.service.refresh('s1');
    const saved = first.saved();
    expect(saved.where).toEqual({ id: 'a1', pushToken: 'tok' });
    expect(saved.data.lastPhase).toBe('waiting');
    expect(saved.data.status).toBeUndefined();

    const second = setup({
      activity: { lastStateHash: saved.data.lastStateHash },
    });
    await second.service.refresh('s1');
    expect(second.send).not.toHaveBeenCalled();
  });

  it('always moves the timestamp forward', async () => {
    const lastSentAt = new Date(Date.now() + 5000);
    const { service, aps } = setup({ activity: { lastSentAt } });
    await service.refresh('s1');
    expect(aps().timestamp).toBe(Math.floor(lastSentAt.getTime() / 1000) + 1);
  });

  it('ends the activity of a deleted session', async () => {
    const { service, saved, aps } = setup({ session: null });
    await service.refresh('s1');
    expect(aps().event).toBe('end');
    expect(saved().data.status).toBe('ENDED');
  });

  it('ends running activities once the flag is off', async () => {
    const { service, saved, aps } = setup({ flag: false });
    await service.refresh('s1');
    expect(aps().event).toBe('end');
    expect(saved().data.status).toBe('ENDED');
  });

  it('leaves a failed send for the next run', async () => {
    const { service, update } = setup({ result: 'RETRY' });
    await service.refresh('s1');
    expect(update).not.toHaveBeenCalled();
  });

  it('only ends its own row when the token is dead', async () => {
    const { service, saved } = setup({ result: 'DEAD' });
    await service.refresh('s1');
    expect(saved().data.status).toBe('ENDED');
  });

  it("never sends one account's session to another on the same phone", async () => {
    const { service, send } = setup({ device: { userId: 'u2' } });
    await service.refresh('s1');
    expect(send).not.toHaveBeenCalled();
  });
});
