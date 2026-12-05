import { ExtractedScheduleEntry } from '../dto/extract-schedule.dto';
import { RawExtractedScheduleEntry } from './gemini.types';
import { normalizeTextValue, normalizeInteger } from './session-normalize.util';

export function normalizeScheduleEntry(
  raw: RawExtractedScheduleEntry,
  fallbackYear: number
): ExtractedScheduleEntry | null {
  const categoryName = normalizeTextValue(raw.categoryName);
  const matchNumber = normalizeInteger(raw.matchNumber);
  const matchCode = normalizeTextValue(raw.matchCode);
  const team1Code = normalizeTextValue(raw.team1Code);
  const team2Code = normalizeTextValue(raw.team2Code);
  const courtName = normalizeTextValue(raw.courtName);
  const date = normalizeIsoDate(raw.date, fallbackYear);
  const startTime = normalizeClockTime(raw.startTime);
  const durationMinutes = normalizeInteger(raw.durationMinutes) ?? undefined;
  const rawLine = normalizeTextValue(raw.rawLine);

  // Drop entries that have nothing actionable.
  const hasTeams = Boolean(team1Code && team2Code);
  if (
    !categoryName &&
    !matchNumber &&
    !matchCode &&
    !hasTeams &&
    !startTime &&
    !date
  ) {
    return null;
  }

  return {
    categoryName,
    matchNumber,
    matchCode,
    team1Code,
    team2Code,
    courtName,
    date,
    startTime,
    durationMinutes,
    rawLine,
  };
}

export function normalizeClockTime(value: unknown): string | undefined {
  const raw = normalizeTextValue(value);
  if (!raw) return undefined;
  const match = raw.match(
    /^(\d{1,2})\s*(?:[:hH]\s*(\d{1,2}))?\s*(am|pm|AM|PM)?$/
  );
  if (!match) return undefined;
  let hour = Number.parseInt(match[1], 10);
  const minute = match[2] ? Number.parseInt(match[2], 10) : 0;
  const meridiem = match[3]?.toLowerCase();
  if (meridiem === 'pm' && hour < 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  if (
    !Number.isFinite(hour) ||
    !Number.isFinite(minute) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return undefined;
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function normalizeIsoDate(
  value: unknown,
  fallbackYear: number
): string | undefined {
  const raw = normalizeTextValue(value);
  if (!raw) return undefined;

  // Already ISO yyyy-mm-dd
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  // dd/mm/yyyy or dd-mm-yyyy or dd/mm (without year)
  const dmy = raw.match(/^(\d{1,2})[/\-.](\d{1,2})(?:[/\-.](\d{2,4}))?$/);
  if (dmy) {
    const day = Number.parseInt(dmy[1], 10);
    const month = Number.parseInt(dmy[2], 10);
    let year = dmy[3] ? Number.parseInt(dmy[3], 10) : fallbackYear;
    if (year < 100) year += 2000;
    if (
      !Number.isFinite(day) ||
      !Number.isFinite(month) ||
      !Number.isFinite(year) ||
      day < 1 ||
      day > 31 ||
      month < 1 ||
      month > 12
    ) {
      return undefined;
    }
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  return undefined;
}
