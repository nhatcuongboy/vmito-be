import { sportLevelsUpdateData } from './sport-levels.helper';

describe('sportLevelsUpdateData', () => {
  it('changes nothing when no levels are sent', () => {
    expect(sportLevelsUpdateData('u1', undefined)).toEqual({});
    expect(sportLevelsUpdateData('u1', [])).toEqual({});
  });

  it('writes the badminton level to the general one only', () => {
    expect(
      sportLevelsUpdateData('u1', [{ sport: 'BADMINTON', level: 5 }])
    ).toEqual({ level: 5 });
  });

  it('stores other sports and clears the ones sent as null', () => {
    expect(
      sportLevelsUpdateData('u1', [
        { sport: 'TENNIS', level: 2 },
        { sport: 'PICKLEBALL', level: null },
      ])
    ).toEqual({
      sportLevels: {
        deleteMany: [{ sport: 'PICKLEBALL' }],
        upsert: [
          {
            where: { userId_sport: { userId: 'u1', sport: 'TENNIS' } },
            create: { sport: 'TENNIS', level: 2 },
            update: { level: 2 },
          },
        ],
      },
    });
  });
});
