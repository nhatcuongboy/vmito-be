import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { RefreshableOptionalJwtAuthGuard } from '../auth/guards/refreshable-optional-jwt-auth.guard';
import { CategoriesService } from '../categories/categories.service';
import { REGISTRATION_ROSTER_INCLUDE } from '../categories/category-includes';
import { PUBLIC_MATCH_SCORING_INCLUDE } from '../categories/scoring/match-include';
import { CategoryAccessService } from '../categories/services/category-access.service';
import { TournamentAccessService } from '../common/tournament-access/tournament-access.service';
import type { ITournamentViewer } from './public-contacts';
import { TournamentParticipantsService } from './services/tournament-participants.service';
import { TournamentQueryService } from './services/tournament-query.service';

const row = (id: string, userId: string | null) => ({
  id,
  tournamentId: 't1',
  name: id,
  userId,
  email: `${id}@example.test`,
  phone: `phone-${id}`,
});
const players = [row('an', 'user-an'), row('binh', null)];

const MANAGERS: Record<string, string[]> = {
  'user-roster': ['PARTICIPANTS'],
  'user-results': ['RESULTS'],
};

const buildPrisma = () => ({
  tournament: {
    findUnique: jest.fn().mockResolvedValue({ hostId: 'user-host' }),
    findFirst: jest.fn().mockResolvedValue({ id: 't1', host: {} }),
  },
  tournamentPlayer: {
    findMany: jest.fn().mockResolvedValue(players),
    findUnique: jest.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve(players.find((player) => player.id === where.id))
    ),
  },
  tournamentManager: {
    findUnique: jest.fn(
      ({ where }: { where: { tournamentId_userId: { userId: string } } }) => {
        const permissions = MANAGERS[where.tournamentId_userId.userId];
        return Promise.resolve(permissions ? { permissions } : null);
      }
    ),
  },
  categoryMatch: {
    count: jest.fn().mockResolvedValue(0),
    findUnique: jest.fn().mockResolvedValue({
      id: 'm1',
      referee: { userId: 'user-referee' },
      category: { tournamentId: 't1', tournament: { hostId: 'user-host' } },
    }),
  },
});

const as = (userId: string, role = 'PLAYER'): ITournamentViewer => ({
  userId,
  role,
});

describe('tournament player contacts', () => {
  const cases: [string, ITournamentViewer | undefined, string[]][] = [
    ['a guest', undefined, []],
    ['an unrelated user', as('user-x'), []],
    ['a manager without the roster scope', as('user-results'), []],
    ['a player: only their own', as('user-an'), ['an']],
    ['a roster manager', as('user-roster'), ['an', 'binh']],
    ['the host', as('user-host'), ['an', 'binh']],
    ['an admin', as('user-x', 'ADMIN'), ['an', 'binh']],
  ];

  it.each(cases)('list and detail for %s', async (_who, viewer, visible) => {
    const prisma = buildPrisma();
    const service = new TournamentParticipantsService(
      prisma as never,
      new TournamentAccessService(prisma as never),
      {} as never,
      {} as never
    );
    const expected = players.map((player) =>
      visible.includes(player.id)
        ? player
        : { ...player, email: null, phone: null }
    );

    expect(await service.getPlayers('t1', viewer)).toEqual(expected);
    expect(
      await Promise.all(players.map(({ id }) => service.getPlayer(id, viewer)))
    ).toEqual(expected);
  });

  const matchCases: [string, ITournamentViewer | undefined, boolean][] = [
    ['a guest', undefined, false],
    ['an unrelated referee', as('user-x', 'REFEREE'), false],
    ['a roster manager', as('user-roster'), false],
    ['the assigned referee', as('user-referee', 'REFEREE'), true],
    ['a results manager', as('user-results'), true],
    ['the host', as('user-host'), true],
  ];

  it.each(matchCases)('match detail for %s', async (_who, viewer, visible) => {
    const prisma = buildPrisma();
    const access = new TournamentAccessService(prisma as never);
    const service = new CategoriesService(
      prisma as never,
      access,
      new CategoryAccessService(prisma as never, access),
      ...([] as unknown as [never, never, never, never, never, never, never])
    );

    await service.getMatchById('m1', viewer);

    const omit = { email: !visible, phone: !visible };
    expect(prisma.categoryMatch.findUnique).toHaveBeenLastCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          participants: {
            include: {
              categoryRegistration: {
                include: {
                  player: { omit },
                  pair: {
                    include: {
                      members: {
                        include: { player: { omit } },
                        orderBy: { position: 'asc' },
                      },
                    },
                  },
                },
              },
            },
          },
        }) as unknown,
      })
    );
  });

  it('never loads contacts for public rosters and scoreboards', () => {
    const omit = { email: true, phone: true };
    const roster = {
      player: { omit },
      pair: {
        include: {
          members: {
            include: { player: { omit } },
            orderBy: { position: 'asc' },
          },
        },
      },
    };
    expect(REGISTRATION_ROSTER_INCLUDE).toEqual(roster);
    expect(PUBLIC_MATCH_SCORING_INCLUDE.participants).toEqual({
      include: { categoryRegistration: { include: roster } },
    });
  });
});

describe('tournament umpire contacts', () => {
  it('are not loaded for the public tournament detail', async () => {
    const prisma = buildPrisma();
    await new TournamentQueryService(prisma as never).findOne('t1');

    expect(prisma.tournament.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          umpires: {
            omit: { email: true, phone: true },
            orderBy: { createdAt: 'asc' },
          },
        }) as unknown,
      })
    );
  });
});

describe('RefreshableOptionalJwtAuthGuard', () => {
  const context = (authorization?: string) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ headers: { authorization } }),
      }),
    }) as unknown as ExecutionContext;
  const guard = new RefreshableOptionalJwtAuthGuard();

  it('lets a guest through', () => {
    expect(
      guard.handleRequest(null, false, undefined, context())
    ).toBeUndefined();
  });

  it('returns the signed-in caller', () => {
    const user = as('user-an');
    expect(
      guard.handleRequest(null, user, undefined, context('Bearer ok'))
    ).toBe(user);
  });

  it('asks for a new token instead of treating a stale one as a guest', () => {
    expect(() =>
      guard.handleRequest(
        null,
        false,
        new Error('expired'),
        context('Bearer x')
      )
    ).toThrow(UnauthorizedException);
  });
});
