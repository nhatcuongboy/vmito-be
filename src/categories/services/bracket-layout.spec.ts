import {
  buildBracketSlots,
  buildFormatForRound,
  collectGroupQualifiers,
  determineRoundNames,
  generateStandardSeeding,
  getRoundOrder,
  nextPowerOf2,
} from './bracket-layout';

const standings = (...ids: string[]) => ({
  standings: ids.map((categoryRegistrationId) => ({ categoryRegistrationId })),
});

describe('bracket-layout', () => {
  describe('collectGroupQualifiers', () => {
    it('interleaves ranks across groups: all #1s, then all #2s', () => {
      expect(
        collectGroupQualifiers(
          [standings('a1', 'a2', 'a3'), standings('b1', 'b2', 'b3')],
          2
        )
      ).toEqual(['a1', 'b1', 'a2', 'b2']);
    });

    it('keeps a null placeholder where a short group has no team for a rank', () => {
      expect(
        collectGroupQualifiers(
          [standings('a1', 'a2'), standings('b1', 'b2'), standings('c1')],
          2
        )
      ).toEqual(['a1', 'b1', 'c1', 'a2', 'b2', null]);
    });

    it('returns nothing for no groups', () => {
      expect(collectGroupQualifiers([], 2)).toEqual([]);
    });
  });

  describe('buildBracketSlots', () => {
    it('places seeds so top seeds meet last and missing seeds become BYEs', () => {
      expect(buildBracketSlots(['s1', 's2', 's3', 's4', 's5'])).toEqual({
        bracketSize: 8,
        totalRounds: 3,
        roundNames: ['QF', 'SF', 'F'],
        // seed order 1,8,4,5,2,7,3,6
        slots: ['s1', null, 's4', 's5', 's2', null, 's3', null],
      });
    });

    it('pairs interleaved group winners cross-pool', () => {
      const { slots } = buildBracketSlots(['1A', '1B', '2A', '2B']);
      expect(slots).toEqual(['1A', '2B', '1B', '2A']);
    });

    it('keeps a null entrant as a BYE at its own seed position', () => {
      const { slots } = buildBracketSlots(['1A', '1B', '2A', null]);
      expect(slots).toEqual(['1A', null, '1B', '2A']);
    });

    it('handles a two-entrant final', () => {
      expect(buildBracketSlots(['x', 'y'])).toEqual({
        bracketSize: 2,
        totalRounds: 1,
        roundNames: ['F'],
        slots: ['x', 'y'],
      });
    });
  });

  describe('round naming and seeding', () => {
    it('names rounds first round → final', () => {
      expect(determineRoundNames(1)).toEqual(['F']);
      expect(determineRoundNames(2)).toEqual(['SF', 'F']);
      expect(determineRoundNames(4)).toEqual(['R16', 'QF', 'SF', 'F']);
      expect(determineRoundNames(6)).toEqual([
        'R64',
        'R32',
        'R16',
        'QF',
        'SF',
        'F',
      ]);
    });

    it('generates standard seeding', () => {
      expect(generateStandardSeeding(1)).toEqual([1]);
      expect(generateStandardSeeding(4)).toEqual([1, 4, 2, 3]);
      expect(generateStandardSeeding(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
    });

    it('rounds up to a power of two', () => {
      expect([1, 2, 3, 5, 8, 9].map(nextPowerOf2)).toEqual([1, 2, 4, 8, 8, 16]);
    });

    it('lists single-elimination rounds earliest first', () => {
      expect(getRoundOrder()).toEqual([
        'R128',
        'R64',
        'R32',
        'R16',
        'QF',
        'SF',
        'F',
      ]);
    });
  });

  describe('buildFormatForRound', () => {
    it('prefers valid per-round overrides, then the elimination format', () => {
      const formatFor = buildFormatForRound({
        matchFormat: 'BEST_OF_1',
        eliminationMatchFormat: 'BEST_OF_3',
        formatConfig: { roundFormats: { F: 'BEST_OF_5', SF: 'BEST_OF_7' } },
      });
      expect(formatFor('F')).toBe('BEST_OF_5');
      expect(formatFor('SF')).toBe('BEST_OF_3'); // invalid override ignored
      expect(formatFor('QF')).toBe('BEST_OF_3');
    });

    it('falls back to the category match format', () => {
      const formatFor = buildFormatForRound({
        matchFormat: 'BEST_OF_1',
        eliminationMatchFormat: null,
        formatConfig: null,
      });
      expect(formatFor('F')).toBe('BEST_OF_1');
    });
  });
});
