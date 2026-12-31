import { VenueSearchService } from './venue-search.service';

type FindManyArgs = {
  where: { id?: { in: string[] } };
  select?: object;
  omit?: object;
  take?: number;
};

const VENUES = [
  { id: 'far', name: 'Sân A', address: '1', lat: 11.5, lng: 107.5 },
  { id: 'near', name: 'Sân B', address: '2', lat: 10.8, lng: 106.7 },
  { id: 'middle', name: 'Sân C', address: '3', lat: 11, lng: 106.9 },
  { id: 'unknown', name: 'Sân D', address: '4', lat: null, lng: null },
];

function createService() {
  const findMany = jest.fn(({ where, select }: FindManyArgs) => {
    const ids = where.id?.in;
    const rows = VENUES.filter((venue) => !ids || ids.includes(venue.id));
    return Promise.resolve(
      select ? rows : rows.map((venue) => ({ ...venue, phone: '0900' }))
    );
  });
  const count = jest.fn().mockResolvedValue(VENUES.length);
  const service = new VenueSearchService(
    { venue: { findMany, count } } as never,
    {} as never,
    {} as never,
    {} as never
  );
  return { service, findMany, count };
}

const nearMe = { sortBy: 'distance', lat: 10.8, lng: 106.7 } as const;

describe('VenueSearchService', () => {
  it('ranks every match but loads only the requested page in full', async () => {
    const { service, findMany, count } = createService();

    const result = await service.searchVenues({ ...nearMe, limit: 2 });

    expect(result.data.map((venue) => venue.id)).toEqual(['near', 'middle']);
    expect(result.data[0]).toMatchObject({ phone: '0900', distance: 0 });
    expect(result.pagination).toMatchObject({ total: 4, totalPages: 2 });
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[0][0].select).toBeDefined();
    expect(findMany.mock.calls[1][0].where).toEqual({
      id: { in: ['near', 'middle'] },
    });
    expect(count).not.toHaveBeenCalled();
  });

  it('keeps private fields out of the page it loads', async () => {
    const { service, findMany } = createService();
    await service.searchVenues(nearMe);
    expect(findMany.mock.calls[1][0].omit).toMatchObject({
      wifiPassword: true,
    });
  });

  it('skips a venue deleted between ranking and loading the page', async () => {
    const { service, findMany } = createService();
    findMany.mockResolvedValueOnce(VENUES).mockResolvedValueOnce([VENUES[1]]);
    const result = await service.searchVenues({ ...nearMe, limit: 2 });
    expect(result.data.map((venue) => venue.id)).toEqual(['near']);
  });

  it('still paginates in the database when it can sort there', async () => {
    const { service, findMany, count } = createService();
    await service.searchVenues({ sortBy: 'name', limit: 2 });
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].take).toBe(2);
    expect(count).toHaveBeenCalledTimes(1);
  });
});
