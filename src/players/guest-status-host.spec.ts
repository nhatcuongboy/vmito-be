import { ForbiddenException } from '@nestjs/common';
import { PlayerSessionStateService } from './services/player-session-state.service';

const HOST: Record<string, unknown> = {
  id: 'host',
  name: 'Host',
  email: 'host@example.test',
  phone: '0900000000',
  password: 'hash',
};

type TFindSession = {
  include: { host?: { select: Record<string, boolean> } };
};

describe('host in the guest status response', () => {
  const findSession = jest.fn(({ include }: TFindSession) =>
    Promise.resolve({
      id: 's1',
      hostId: 'host',
      players: [],
      courts: [],
      // Same as Prisma: only the selected columns come back
      ...(include.host && {
        host: Object.fromEntries(
          Object.keys(include.host.select).map((key) => [key, HOST[key]])
        ),
      }),
    })
  );
  const prisma = {
    player: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'p1', joinCode: 'CODE0001', sessionId: 's1' }),
    },
    session: { findUnique: findSession },
  };
  const service = new PlayerSessionStateService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );

  beforeEach(() => findSession.mockClear());

  it('returns the host name and no contact details', async () => {
    const { session } = await service.getPlayerStatusById('p1', 'CODE0001');

    expect(session.host).toEqual({ id: 'host', name: 'Host' });
  });

  it('does not load the session when the code is wrong', async () => {
    await expect(service.getPlayerStatusById('p1', 'WRONG')).rejects.toThrow(
      ForbiddenException
    );
    expect(findSession).not.toHaveBeenCalled();
  });
});
