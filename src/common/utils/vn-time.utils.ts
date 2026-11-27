/**
 * Vietnam wall-clock helpers. Vietnam is UTC+7 with no DST, so a fixed offset
 * is safe and keeps results independent of the server's own timezone (UTC in
 * production) — unlike Date#getHours/setHours.
 */
export const VN_TIME_ZONE = 'Asia/Ho_Chi_Minh';
export const VN_UTC_OFFSET = '+07:00';
export const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

/** Shift a UTC instant so its getUTC* fields read as Vietnam wall-clock. */
export const toVietnamWallClock = (date: Date): Date =>
  new Date(date.getTime() + VN_OFFSET_MS);

/** Inverse of {@link toVietnamWallClock}. */
export const fromVietnamWallClock = (date: Date): Date =>
  new Date(date.getTime() - VN_OFFSET_MS);

/** Weekday (0 = Sunday) and hour in Vietnam time. */
export function toVietnamDayHour(date: Date): { day: number; hour: number } {
  const vn = toVietnamWallClock(date);
  return { day: vn.getUTCDay(), hour: vn.getUTCHours() };
}

/**
 * Today's Vietnam calendar date as a date-only value at UTC midnight — the
 * representation date-only DB columns (e.g. tournament dates) use.
 */
export const getVietnamTodayDate = (now = new Date()): Date => {
  const vn = toVietnamWallClock(now);
  return new Date(
    Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate())
  );
};

/** Today's Vietnam calendar date as `YYYY-MM-DD`. */
export const getVietnamTodayIso = (now = new Date()): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: VN_TIME_ZONE }).format(now);
