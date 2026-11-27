import { CreateSessionDto } from '../dto/create-session.dto';

/**
 * Clone session data with a new date while preserving time
 */
export function cloneSessionWithNewDate(
  baseSession: CreateSessionDto,
  newDate: Date
): CreateSessionDto {
  const startTime = baseSession.startTime
    ? new Date(baseSession.startTime)
    : new Date();
  const endTime = baseSession.endTime
    ? new Date(baseSession.endTime)
    : new Date();

  // Preserve time (hours:minutes) from base session
  const newStartTime = new Date(newDate);
  newStartTime.setHours(startTime.getHours(), startTime.getMinutes(), 0, 0);

  const newEndTime = new Date(newDate);
  newEndTime.setHours(endTime.getHours(), endTime.getMinutes(), 0, 0);

  return {
    ...baseSession,
    startTime: newStartTime.toISOString(),
    endTime: newEndTime.toISOString(),
  };
}

/**
 * Calculate recurring dates based on weekdays and number of weeks
 */
export function calculateRecurringDates(
  startDate: Date,
  weekdays: number[],
  numberOfWeeks: number
): Date[] {
  const dates: Date[] = [];

  for (let week = 0; week < numberOfWeeks; week++) {
    for (const weekday of weekdays) {
      const date = new Date(startDate);

      // Calculate days to add
      const currentWeekday = startDate.getDay();
      let daysToAdd = (weekday - currentWeekday + 7) % 7;
      daysToAdd += week * 7;

      date.setDate(startDate.getDate() + daysToAdd);
      dates.push(date);
    }
  }

  return dates;
}

/**
 * Format date to YYYY-MM-DD for comparison
 */
export function formatDateOnly(date: Date): string {
  return date.toISOString().split('T')[0];
}
