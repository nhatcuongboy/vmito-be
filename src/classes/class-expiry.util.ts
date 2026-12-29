import { Prisma } from '@prisma/client';
import { getVietnamTodayDate } from '../common/utils/vn-time.utils';

/**
 * Classes that have not ended yet. `endDate` is a date-only value stored at
 * UTC midnight and the last day still counts, so a class ends once Vietnam's
 * calendar moves past it. No end date means the class runs indefinitely.
 */
export const notEndedClassWhere = (
  now = new Date()
): Prisma.ClassWhereInput => ({
  OR: [{ endDate: null }, { endDate: { gte: getVietnamTodayDate(now) } }],
});
