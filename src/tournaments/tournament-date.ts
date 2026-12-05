import { getVietnamTodayDate } from '../common/utils/vn-time.utils';

/**
 * Tournament dates are date-only values stored at UTC midnight, so comparing
 * against today's Vietnam date in that same representation keeps a tournament
 * from expiring during its final day.
 */
export { getVietnamTodayDate };

export const isTournamentDateExpired = (
  endDate: Date,
  now = new Date()
): boolean => endDate.getTime() < getVietnamTodayDate(now).getTime();

export const isTournamentStartDateInPast = (
  startDate: Date,
  now = new Date()
): boolean => startDate.getTime() < getVietnamTodayDate(now).getTime();
