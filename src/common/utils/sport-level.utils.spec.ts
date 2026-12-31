import { levelForSport } from './sport-level.utils';

describe('levelForSport', () => {
  const user = {
    level: 4,
    sportLevels: [{ sport: 'TENNIS' as const, level: 1 }],
  };

  it('prefers the level of the sport', () => {
    expect(levelForSport(user, 'TENNIS')).toBe(1);
  });

  it('falls back to the general level', () => {
    expect(levelForSport(user, 'PICKLEBALL')).toBe(4);
    expect(levelForSport(user, null)).toBe(4);
    expect(levelForSport({ level: 4 }, 'TENNIS')).toBe(4);
  });

  it('is null when nothing is known', () => {
    expect(levelForSport(null, 'TENNIS')).toBeNull();
    expect(
      levelForSport({ level: null, sportLevels: [] }, 'TENNIS')
    ).toBeNull();
  });
});
