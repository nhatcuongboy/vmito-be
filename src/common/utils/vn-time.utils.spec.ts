import {
  fromVietnamWallClock,
  getVietnamTodayDate,
  getVietnamTodayIso,
  toVietnamDayHour,
  toVietnamWallClock,
} from './vn-time.utils';

describe('vn-time.utils', () => {
  it('reads 17:00Z as the next Vietnam day at 00:00', () => {
    // 2026-09-06T17:00Z = Monday 2026-09-07 00:00 in Hà Nội.
    const at = new Date('2026-09-06T17:00:00.000Z');
    expect(toVietnamDayHour(at)).toEqual({ day: 1, hour: 0 });
    expect(getVietnamTodayDate(at).toISOString()).toBe(
      '2026-09-07T00:00:00.000Z'
    );
    expect(getVietnamTodayIso(at)).toBe('2026-09-07');
  });

  it('keeps the same Vietnam day just before midnight', () => {
    const at = new Date('2026-09-06T16:59:59.999Z');
    expect(toVietnamDayHour(at)).toEqual({ day: 0, hour: 23 });
    expect(getVietnamTodayIso(at)).toBe('2026-09-06');
  });

  it('round-trips wall-clock shifts', () => {
    const at = new Date('2026-01-01T05:30:00.000Z');
    expect(fromVietnamWallClock(toVietnamWallClock(at)).getTime()).toBe(
      at.getTime()
    );
  });
});
