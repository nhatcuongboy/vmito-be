import { ConflictException } from '@nestjs/common';
import { CourtDrawService } from './court-draw.service';

describe('CourtDrawService.applyDraw', () => {
  const court = (id: string) => ({ id, courtNumber: 1, courtName: null });
  const draw = {
    id: 'd1',
    status: 'DRAFT',
    result: {
      matches: ['m1', 'm2'].map((matchId, i) => ({
        matchId,
        startTime: '2027-01-10T01:00:00.000Z',
        fromCourt: court(i ? 'c2' : 'c1'),
        toCourt: court(i ? 'c1' : 'c2'),
      })),
    },
  };

  const setup = (movedCount: number) => {
    const order: string[] = [];
    const notify = jest.fn(() => {
      order.push('notify');
      return Promise.resolve();
    });
    const prepareMatches = jest.fn(() => {
      order.push('prepare');
      return Promise.resolve(notify);
    });
    const tx = {
      tournamentDraw: {
        findFirst: jest.fn().mockResolvedValue(draw),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue(draw),
      },
      categoryMatch: {
        updateMany: jest.fn(() => {
          order.push('move');
          return Promise.resolve({ count: movedCount });
        }),
      },
    };
    const prisma = {
      tournament: { findUnique: jest.fn().mockResolvedValue({ hostId: 'h' }) },
      tournamentDraw: { findFirst: jest.fn().mockResolvedValue(draw) },
      $transaction: jest.fn((work: (client: typeof tx) => unknown) => work(tx)),
    };
    const service = new CourtDrawService(
      prisma as never,
      { assertHostOrAdmin: jest.fn() } as never,
      {} as never,
      { notifyTournamentEvent: jest.fn() } as never,
      { prepareMatches } as never
    );
    return { service, notify, prepareMatches, order };
  };

  it('reads the old courts first and tells players once the move is saved', async () => {
    const { service, prepareMatches, order } = setup(1);
    await service.applyDraw('t1', 'd1', 'h');
    expect(prepareMatches).toHaveBeenCalledWith(['m1', 'm2'], 'h');
    expect(order).toEqual(['prepare', 'move', 'move', 'notify']);
  });

  it('tells nobody when the schedule changed and nothing moved', async () => {
    const { service, notify } = setup(0);
    await expect(service.applyDraw('t1', 'd1', 'h')).rejects.toThrow(
      ConflictException
    );
    expect(notify).not.toHaveBeenCalled();
  });
});
