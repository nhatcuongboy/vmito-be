import { SessionDetailService } from './services/session-detail.service';
import { SessionDiscoveryService } from './services/session-discovery.service';
import { SessionListingService } from './services/session-listing.service';
import { SessionRecommendationsService } from './services/session-recommendations.service';

type THostArgs = {
  include: { host: { select: Record<string, boolean> } };
};

const PUBLIC_SELECT = { id: true, name: true, image: true };
const host = { id: 'h1', name: 'Host', image: null };
const publicHost = { ...host, email: '' };
const session = {
  id: 's1',
  name: 'Kèo A',
  hostId: 'h1',
  host,
  isInternal: false,
  status: 'PREPARING',
  startTime: new Date('2027-01-01T12:00:00.000Z'),
  endTime: new Date('2027-01-01T14:00:00.000Z'),
  numberOfCourts: 1,
  maxPlayersPerCourt: 8,
  requiredLevels: [],
  courts: [],
  players: [],
  venue: null,
  feeConfig: null,
  club: null,
  _count: { players: 0, courts: 1 },
};

/** The `host` select of every call made to a mocked Prisma query. */
const hostSelects = (query: jest.Mock) =>
  (query.mock.calls as [THostArgs][]).map(([args]) => args.include.host.select);

describe('public session host: email is not loaded, the key stays', () => {
  it('detail', async () => {
    const findFirst = jest.fn().mockResolvedValue(session);
    const service = new SessionDetailService(
      { session: { findFirst } } as never,
      undefined as never
    );

    const result = await service.findOne('s1');

    expect(hostSelects(findFirst)).toEqual([PUBLIC_SELECT]);
    expect(result.host).toEqual(publicHost);
  });

  it('available', async () => {
    const findMany = jest.fn().mockResolvedValue([session]);
    const service = new SessionDiscoveryService(
      {
        session: { findMany, count: jest.fn().mockResolvedValue(1) },
      } as never,
      undefined as never,
      undefined as never
    );

    const { data } = await service.findAvailable({});

    expect(hostSelects(findMany)).toEqual([PUBLIC_SELECT]);
    expect(data.map((item) => item.host)).toEqual([publicHost]);
  });

  it('public list of a host', async () => {
    const findMany = jest.fn().mockResolvedValue([session]);
    const service = new SessionListingService(
      {
        session: { findMany, count: jest.fn().mockResolvedValue(1) },
      } as never,
      undefined as never
    );

    const { data } = await service.getPublicSessions('h1');

    expect(hostSelects(findMany)).toEqual([PUBLIC_SELECT]);
    expect(data.map((item) => item.host)).toEqual([publicHost]);
  });

  it.each([
    ['recommendations', [[session]]],
    ['fallback recommendations', [[], [session]]],
  ])('%s', async (_name, pages) => {
    const findUnique = jest.fn().mockResolvedValue({ ...session, id: 's0' });
    const findMany = jest.fn();
    pages.forEach((page) => findMany.mockResolvedValueOnce(page));
    const service = new SessionRecommendationsService({
      session: { findUnique, findMany },
    } as never);

    const { data } = await service.getSessionRecommendations('s0');

    expect(hostSelects(findUnique)).toEqual([PUBLIC_SELECT]);
    expect(hostSelects(findMany)).toEqual(pages.map(() => PUBLIC_SELECT));
    expect(data.map((item) => item.host)).toEqual([publicHost]);
  });
});
