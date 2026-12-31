import { ForbiddenException } from '@nestjs/common';
import { RefreshableOptionalJwtAuthGuard } from '../auth/guards/refreshable-optional-jwt-auth.guard';
import { hideOtherPlayerContacts } from '../common/utils/player-code.utils';
import { SessionAccessService } from '../common/session-access/session-access.service';
import { SessionDetailService } from '../sessions/services/session-detail.service';
import { SessionLiveService } from '../sessions/services/session-live.service';
import { SessionQueueService } from '../sessions/services/session-queue.service';
import { SessionsController } from '../sessions/sessions.controller';
import { PlayersService } from './players.service';
import { PlayerSessionStateService } from './services/player-session-state.service';

const makePlayer = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  userId: null,
  createdByUserId: null,
  phone: `phone-${id}`,
  joinCode: `code-${id}`,
  qrCodeData: `qr-${id}`,
  registrationStatus: 'APPROVED',
  ...extra,
});

const an = makePlayer('an', { userId: 'u-an' });
const guest = makePlayer('guest', { createdByUserId: 'u-an' });
const binh = makePlayer('binh', { userId: 'u-binh' });
const players = [an, guest, binh];
const session = {
  id: 's1',
  hostId: 'host',
  status: 'PREPARING',
  isInternal: false,
  requirePlayerInfo: false,
  players,
  courts: [],
  club: null,
};

const codesOf = (rows: { joinCode: string }[]) => rows.map((r) => r.joinCode);
const phonesOf = (rows: { phone: string | null }[]) => rows.map((r) => r.phone);
const ALL = ['code-an', 'code-guest', 'code-binh'];
const ALL_PHONES = ['phone-an', 'phone-guest', 'phone-binh'];
const NO_PHONES = [null, null, null];

describe('who receives a player code and phone', () => {
  const prisma = {
    session: {
      findFirst: jest.fn().mockResolvedValue(session),
      findUnique: jest.fn().mockResolvedValue(session),
    },
    player: {
      findMany: jest.fn().mockResolvedValue(players),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    sessionManager: {
      findUnique: jest.fn(
        ({ where }: { where: { sessionId_userId: { userId: string } } }) =>
          Promise.resolve(
            where.sessionId_userId.userId === 'cohost' ? { id: 'm1' } : null
          )
      ),
    },
  };
  const access = new SessionAccessService(prisma as never, {} as never);
  const sessions = new SessionDetailService(prisma as never, access);
  const live = new SessionLiveService(prisma as never, access);
  const queue = new SessionQueueService(prisma as never, {} as never, access);
  const state = new PlayerSessionStateService(
    prisma as never,
    ...([{}, {}, {}, {}] as never as [never, never, never, never])
  );
  // Facade: only these two collaborators are used by the reads under test.
  const facade = <T>(target: { prototype: T }): T =>
    Object.assign(Object.create(target.prototype as object) as object, {
      prisma,
      sessionAccess: access,
    }) as T;
  const playersService = facade<PlayersService>(PlayersService);

  it.each([
    ['anonymous', undefined, ['', '', '']],
    ['a stranger', { userId: 'x' }, ['', '', '']],
    ['the host', { userId: 'host' }, ALL],
    ['a co-host', { userId: 'cohost' }, ALL],
    ['an admin', { userId: 'x', role: 'ADMIN' }, ALL],
  ])('session detail and live reads: %s', async (_name, viewer, expected) => {
    const detail = await sessions.findOne('s1', undefined, viewer);
    const status = await live.getStatus('s1', viewer);

    expect(codesOf(detail.players)).toEqual(expected);
    expect(codesOf(status.session.players)).toEqual(expected);
    expect(codesOf(await live.getPlayers('s1', viewer))).toEqual(expected);
  });

  it.each([
    ['a stranger', { userId: 'x' }, NO_PHONES],
    ['another player', { userId: 'u-binh' }, [null, null, 'phone-binh']],
    [
      'a player who registered a guest',
      { userId: 'u-an' },
      ['phone-an', 'phone-guest', null],
    ],
    ['the host', { userId: 'host' }, ALL_PHONES],
    ['a co-host', { userId: 'cohost' }, ALL_PHONES],
    ['an admin', { userId: 'x', role: 'ADMIN' }, ALL_PHONES],
  ])('phones in the live reads: %s', async (_name, viewer, expected) => {
    const status = await live.getStatus('s1', viewer);
    const waits = await queue.getWaitTimeStats('s1', viewer);

    expect(phonesOf(await live.getPlayers('s1', viewer))).toEqual(expected);
    expect(phonesOf(status.session.players)).toEqual(expected);
    expect(phonesOf(waits.waitingPlayers)).toEqual(expected);
    expect(phonesOf(waits.playingPlayers)).toEqual(expected);
  });

  it.each([
    ['anonymous', undefined, false],
    ['a player', { userId: 'u-an' }, false],
    ['the host', { userId: 'host' }, true],
    ['a co-host', { userId: 'cohost' }, true],
    ['an admin', { userId: 'x', role: 'ADMIN' }, true],
  ])('phones in the session detail: %s', async (_name, viewer, visible) => {
    const pending = makePlayer('cho', { registrationStatus: 'PENDING' });
    prisma.session.findFirst.mockResolvedValueOnce({
      ...session,
      players: [...players, pending],
    });
    const detail = await sessions.findOne('s1', undefined, viewer);
    const rows = [...detail.players, ...detail.pendingPlayers];

    expect(rows).toHaveLength(4);
    if (visible) {
      expect(rows.map((row) => row.phone)).toEqual([
        ...ALL_PHONES,
        'phone-cho',
      ]);
    } else {
      // Missing rather than null: a form would save null back
      expect(rows.some((row) => 'phone' in row)).toBe(false);
    }
  });

  it('session detail asks for a new token when the one sent has expired', () => {
    const guards = Reflect.getMetadata(
      '__guards__',
      Object.getOwnPropertyDescriptor(SessionsController.prototype, 'findOne')
        ?.value as object
    ) as unknown[];

    expect(guards).toEqual([RefreshableOptionalJwtAuthGuard]);
  });

  it('wait times: no code for a stranger, all of them for the host', async () => {
    const asOther = await queue.getWaitTimeStats('s1', { userId: 'x' });
    const asHost = await queue.getWaitTimeStats('s1', { userId: 'host' });

    expect(JSON.stringify(asOther)).not.toMatch(/(phone|code|qr)-/);
    expect(asOther.stats).toEqual(asHost.stats);
    expect(codesOf(asHost.waitingPlayers)).toEqual(ALL);
  });

  it('does not add a phone key to rows that never loaded it', () => {
    const [row] = hideOtherPlayerContacts([{ userId: 'u' }], undefined, false);

    expect(row).toEqual({ userId: 'u', joinCode: '' });
  });

  it('gives a player their own code and those of guests they registered', async () => {
    const viewer = { userId: 'u-an' };

    expect(codesOf(await live.getPlayers('s1', viewer))).toEqual([
      'code-an',
      'code-guest',
      '',
    ]);
  });

  it('player detail: host yes, another player no', async () => {
    prisma.player.findUnique.mockResolvedValue({ ...an, session });

    const asHost = await playersService.findOne('an', { userId: 'host' });
    const asOther = await playersService.findOne('an', { userId: 'u-binh' });

    expect(asHost.joinCode).toBe('code-an');
    expect(asHost.phone).toBe('phone-an');
    expect(asOther).toMatchObject({
      joinCode: '',
      qrCodeData: null,
      phone: null,
    });
  });

  it('guest lookup needs the matching code to show the phone and code', async () => {
    prisma.player.findUnique.mockResolvedValue(an);

    expect(await state.getPlayerForGuest('an', 'code-an')).toEqual(an);
    for (const code of [undefined, '', 'code-binh']) {
      expect(await state.getPlayerForGuest('an', code)).toMatchObject({
        name: 'an',
        phone: null,
        joinCode: '',
      });
    }
  });

  it('guest status shows only the guest their own private details', async () => {
    prisma.player.findUnique.mockResolvedValue({ ...an, sessionId: 's1' });
    prisma.session.findUnique.mockResolvedValueOnce({
      ...session,
      courts: [
        {
          id: 'c1',
          currentPlayers: [an, binh],
          currentMatch: { id: 'm1', players: [{ position: 1, player: binh }] },
        },
        { id: 'c2', currentPlayers: [], currentMatch: null },
      ],
    });

    const result = await state.getPlayerStatusById('an', 'code-an');
    const json = JSON.stringify(result);

    expect(result.session.players[0]).toEqual(an);
    expect(result.session.courts[1].currentMatch).toBeNull();
    expect(json).not.toMatch(/(phone|code|qr)-(binh|guest)/);
    await expect(state.getPlayerStatusById('an', 'nope')).rejects.toThrow(
      ForbiddenException
    );
  });

  it('confirming returns no code and only the phone that was sent', async () => {
    prisma.player.findUnique.mockResolvedValue({ ...an, session });
    prisma.player.update.mockResolvedValue(an);

    expect(await state.confirm('an', { name: 'An' })).toMatchObject({
      joinCode: '',
      qrCodeData: null,
      phone: null,
    });
    expect(await state.confirm('an', { phone: '09' })).toMatchObject({
      phone: '09',
    });
  });
});
