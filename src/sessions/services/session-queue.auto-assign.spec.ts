import { BadRequestException, ConflictException } from '@nestjs/common';
import { SessionQueueService } from './session-queue.service';

type PlayerWhere = {
  id?: { in: string[] };
  status: string;
  registrationStatus?: string;
};

/** In-memory session whose claims behave like Postgres conditional updates. */
function createContext(options: { pending?: string[]; courts?: number } = {}) {
  const players = Array.from({ length: 8 }, (_, i) => ({
    id: `p${i + 1}`,
    status: 'WAITING',
    registrationStatus: options.pending?.includes(`p${i + 1}`)
      ? 'PENDING'
      : 'APPROVED',
    waitingSince: new Date(),
  }));
  const courts = Array.from({ length: options.courts ?? 2 }, (_, i) => ({
    id: `c${i + 1}`,
    status: 'EMPTY',
    currentMatchId: null as string | null,
  }));
  const matchesWhere = (player: (typeof players)[number], where: PlayerWhere) =>
    (!where.id || where.id.in.includes(player.id)) &&
    player.status === where.status &&
    (!where.registrationStatus ||
      player.registrationStatus === where.registrationStatus);

  const tx = {
    session: {
      findUnique: jest.fn().mockResolvedValue({ status: 'IN_PROGRESS' }),
    },
    court: {
      findMany: jest.fn(() =>
        Promise.resolve(
          courts.filter((c) => c.status === 'EMPTY').map((c) => ({ ...c }))
        )
      ),
      updateMany: jest.fn(({ where }: { where: { id: string } }) => {
        const court = courts.find((c) => c.id === where.id)!;
        if (court.status !== 'EMPTY' || court.currentMatchId) {
          return Promise.resolve({ count: 0 });
        }
        court.status = 'IN_USE';
        return Promise.resolve({ count: 1 });
      }),
      update: jest.fn(
        (args: { where: { id: string }; data: { currentMatchId: string } }) => {
          const court = courts.find((c) => c.id === args.where.id)!;
          return Promise.resolve(Object.assign(court, args.data));
        }
      ),
    },
    player: {
      findMany: jest.fn(({ where }: { where: PlayerWhere }) =>
        Promise.resolve(
          players.filter((p) => matchesWhere(p, where)).map((p) => ({ ...p }))
        )
      ),
      updateMany: jest.fn(({ where }: { where: PlayerWhere }) => {
        const claimed = players.filter((p) => matchesWhere(p, where));
        claimed.forEach((p) => (p.status = 'PLAYING'));
        return Promise.resolve({ count: claimed.length });
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    match: {
      create: jest.fn(({ data }: { data: { courtId: string } }) =>
        Promise.resolve({ id: `match-${data.courtId}`, ...data })
      ),
    },
    matchPlayer: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    ...tx,
    $transaction: jest.fn((run: (client: typeof tx) => Promise<unknown>) =>
      run(tx)
    ),
  };
  const service = new SessionQueueService(
    prisma as never,
    {} as never,
    {} as never
  );
  return { prisma, players, courts, service };
}

const assignedPlayerIds = (ctx: ReturnType<typeof createContext>) =>
  ctx.prisma.matchPlayer.create.mock.calls.map(
    ([args]: [{ data: { playerId: string } }]) => args.data.playerId
  );

describe('SessionQueueService.autoAssign', () => {
  it('fills every court it has players for', async () => {
    const ctx = createContext();
    const result = await ctx.service.autoAssign('s1');
    expect(result.matchesCreated).toBe(2);
    expect(ctx.courts.map((c) => c.currentMatchId)).toEqual([
      'match-c1',
      'match-c2',
    ]);
  });

  it('never puts a player still awaiting approval on a court', async () => {
    const ctx = createContext({ pending: ['p1', 'p2'] });
    const result = await ctx.service.autoAssign('s1');
    expect(result.matchesCreated).toBe(1);
    expect(assignedPlayerIds(ctx)).toEqual(['p3', 'p4', 'p5', 'p6']);
  });

  it('does not count pending players towards a full court', async () => {
    const ctx = createContext({ pending: ['p1', 'p2', 'p3', 'p4', 'p5'] });
    await expect(ctx.service.autoAssign('s1')).rejects.toBeInstanceOf(
      BadRequestException
    );
  });

  it('creates one match per court when two managers press it together', async () => {
    const ctx = createContext();
    const results = await Promise.allSettled([
      ctx.service.autoAssign('s1'),
      ctx.service.autoAssign('s1'),
    ]);
    const created = results.reduce(
      (sum, r) => sum + (r.status === 'fulfilled' ? r.value.matchesCreated : 0),
      0
    );
    expect(created).toBe(2);
    expect(ctx.prisma.match.create).toHaveBeenCalledTimes(2);
    expect(new Set(assignedPlayerIds(ctx)).size).toBe(8);
  });

  it('skips a court taken since it was read and still fills the other', async () => {
    const ctx = createContext();
    ctx.prisma.court.updateMany.mockResolvedValueOnce({ count: 0 });
    const result = await ctx.service.autoAssign('s1');
    expect(result.matches.map((m) => m.courtId)).toEqual(['c2']);
  });

  it('answers 409 when every court was taken in the meantime', async () => {
    const ctx = createContext({ courts: 1 });
    ctx.prisma.court.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(ctx.service.autoAssign('s1')).rejects.toBeInstanceOf(
      ConflictException
    );
    expect(ctx.prisma.match.create).not.toHaveBeenCalled();
  });
});
