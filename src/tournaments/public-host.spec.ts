import { TournamentDiscoveryService } from './services/tournament-discovery.service';
import { TournamentQueryService } from './services/tournament-query.service';

type THostArgs = {
  include: { host: { select: Record<string, boolean> } };
};

const tournament = {
  id: 't1',
  name: 'Giải A',
  contactEmail: 'contact@example.com',
  host: { id: 'h1', name: 'Host', image: null },
};

/** The `host` select a mocked Prisma query was called with. */
const hostSelect = (query: jest.Mock) =>
  (query.mock.calls as [THostArgs][])[0][0].include.host.select;

describe('public tournament host', () => {
  it('detail: does not load the host email, keeps the key for old apps', async () => {
    const findFirst = jest.fn().mockResolvedValue(tournament);
    const service = new TournamentQueryService({
      tournament: { findFirst },
      categoryMatch: { count: jest.fn().mockResolvedValue(3) },
    } as never);

    const result = await service.findOne('t1');

    expect(hostSelect(findFirst)).toEqual({
      id: true,
      name: true,
      image: true,
    });
    expect(result.host).toEqual({ ...tournament.host, email: '' });
    expect(result.contactEmail).toBe('contact@example.com');
    expect(result.scheduledMatchesCount).toBe(3);
  });

  it('list: does not load the host email, keeps the key for old apps', async () => {
    const findMany = jest.fn().mockResolvedValue([tournament]);
    const service = new TournamentDiscoveryService(
      { tournament: { findMany } } as never,
      {} as never,
      {} as never
    );

    const [result] = await service.findAll();

    expect(hostSelect(findMany)).toEqual({ id: true, name: true, image: true });
    expect(result.host).toEqual({ ...tournament.host, email: '' });
    expect(result.isFavorite).toBe(false);
  });
});
