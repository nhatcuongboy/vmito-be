import {
  ExtractedCourt,
  ExtractedSessionDto,
  ExtractedVenue,
} from '../dto/extract-session.dto';
import { removeVietnameseTones } from '../../common/utils/string.utils';
import { isSportType } from '../../common/utils/sport.utils';
import {
  getLevelsInRange,
  isValidLevel,
  sortLevelsByRank,
} from '../../common/constants/level.constants';
import { VN_UTC_OFFSET } from '../../common/utils/vn-time.utils';
import {
  DEFAULT_MAX_PLAYERS_PER_COURT,
  LEVEL_SHORT_NAME_MAP,
} from './gemini.constants';
import {
  RawExtractedVenue,
  RawExtractedCourt,
  RawExtractedSession,
  VenueMatch,
} from './gemini.types';

export function normalizeTextValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().replace(/\s+/g, ' ');
  if (!normalized || normalized.toLowerCase() === 'null') return undefined;
  return normalized;
}

export function normalizeInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value);
  }
  if (typeof value !== 'string') return undefined;
  const digits = value.match(/\d+/g)?.join('');
  if (!digits) return undefined;
  const parsed = Number.parseInt(digits, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function normalizeMoney(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const rounded = Math.round(value);
    return rounded > 0 && rounded < 1000 ? rounded * 1000 : rounded;
  }
  if (typeof value !== 'string') return undefined;

  const normalized = value.toLowerCase().trim();
  const numberText = normalized.replace(/[^\d.,k]/g, '').replace(/,/g, '.');
  if (!numberText) return undefined;

  if (numberText.includes('k')) {
    const parsed = Number.parseFloat(numberText.replace('k', ''));
    return Number.isFinite(parsed) ? Math.round(parsed * 1000) : undefined;
  }

  const digits = normalized.match(/\d+/g)?.join('');
  if (!digits) return undefined;
  const parsed = Number.parseInt(digits, 10);
  if (!Number.isFinite(parsed)) return undefined;
  return parsed > 0 && parsed < 1000 ? parsed * 1000 : parsed;
}

export function normalizePhone(value: unknown): string | undefined {
  const raw = normalizeTextValue(value);
  if (!raw) return undefined;
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('84') && digits.length >= 11) {
    digits = `0${digits.slice(2)}`;
  }
  if (!digits.startsWith('0') && digits.length === 9) {
    digits = `0${digits}`;
  }
  return digits.length >= 10 ? digits : undefined;
}

export function normalizeDateTime(value: unknown): string | undefined {
  const raw = normalizeTextValue(value);
  if (!raw) return undefined;

  const valueWithOffset = /(?:z|[+-]\d{2}:?\d{2})$/i.test(raw)
    ? raw
    : `${raw}${VN_UTC_OFFSET}`;
  const date = new Date(valueWithOffset);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

export function calculateDurationMinutes(
  startTime?: string,
  endTime?: string
): number | undefined {
  if (!startTime || !endTime) return undefined;
  const start = new Date(startTime).getTime();
  const end = new Date(endTime).getTime();
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) {
    return undefined;
  }
  return Math.round((end - start) / 60000);
}

export function normalizeLevelToken(value: string): number[] {
  const normalized = removeVietnameseTones(value)
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
  const compact = normalized.replace(/\s+/g, '');

  const matches: number[] = [];
  const add = (level: number) => {
    if (!matches.includes(level)) matches.push(level);
  };

  const hasBeginnerMinus =
    compact.includes('Y-') ||
    compact.includes('YEU-') ||
    compact.includes('BEGINNER-');
  const hasBeginnerPlus =
    compact.includes('Y+') ||
    compact.includes('YEU+') ||
    compact.includes('BEGINNER+');
  const hasPlainBeginner =
    /\bY\b/.test(normalized) ||
    /(^|[^A-Z])YEU($|[^A-Z+-])/.test(normalized) ||
    /(^|[^A-Z])BEGINNER($|[^A-Z+-])/.test(normalized);

  if (hasBeginnerMinus) add(9);
  if (hasPlainBeginner) {
    add(1);
  }
  if (hasBeginnerPlus) add(10);
  if (compact.includes('TBY') || compact.includes('TRUNGBINHYEU')) add(2);
  if (compact.includes('TB-') || compact.includes('TRUNGBINH-')) add(3);
  if (compact.includes('TB+') || compact.includes('TRUNGBINH+')) add(5);
  if (
    /\bTB\b/.test(normalized) ||
    (compact.includes('TRUNGBINH') &&
      !compact.includes('TRUNGBINHYEU') &&
      !compact.includes('TRUNGBINH-') &&
      !compact.includes('TRUNGBINH+'))
  ) {
    add(4);
  }
  if (/\bK\b|KHA|ADVANCED/.test(normalized)) add(6);
  if (/\bBC\b|BAN CHUYEN|BAN-CHUYEN|MANH|GIOI|SEMIPRO/.test(normalized)) {
    add(7);
  }
  if (/\bCN\b|CHUYEN NGHIEP|CHUYENNGHIEP|PRO/.test(normalized)) add(8);

  if (
    matches.length >= 2 &&
    /\b(DEN|TO|THRU|THROUGH)\b|[-–—]/.test(normalized)
  ) {
    return getLevelsInRange(matches[0], matches[matches.length - 1]);
  }

  return matches;
}

export function normalizeRequiredLevels(
  value: RawExtractedSession['requiredLevels']
): number[] | undefined {
  if (value === null || value === undefined) return undefined;
  const values = Array.isArray(value) ? value : [value];
  const levels = values.flatMap((item) => {
    if (typeof item === 'number' && isValidLevel(item)) return [item];
    if (typeof item !== 'string') return [];
    const direct = LEVEL_SHORT_NAME_MAP[item];
    if (direct) return [direct];
    return normalizeLevelToken(item);
  });
  const unique = [...new Set(levels)].filter(isValidLevel);
  return unique.length > 0 ? sortLevelsByRank(unique) : undefined;
}

export function normalizeVenue(
  venue?: RawExtractedVenue | null
): ExtractedVenue | undefined {
  if (!venue) return undefined;
  // newAddress is intentionally not populated here: it is always derived
  // server-side (VenuesService) from streetAddress + newDistrict + newCity,
  // never accepted as freeform AI-guessed text. The AI only suggests the
  // administrative units (newDistrict/newCity) when it can identify them.
  const normalized: ExtractedVenue = {
    name: normalizeTextValue(venue.name),
    address: normalizeTextValue(venue.address),
    district: normalizeTextValue(venue.district),
    city: normalizeTextValue(venue.city),
    newDistrict: normalizeTextValue(venue.newDistrict),
    newCity: normalizeTextValue(venue.newCity),
  };
  return Object.values(normalized).some(Boolean) ? normalized : undefined;
}

export function normalizeCourts(
  rawCourts?: RawExtractedCourt[] | null,
  courtNames?: Array<string | number> | null
): ExtractedCourt[] | undefined {
  if (Array.isArray(rawCourts) && rawCourts.length > 0) {
    const courts = rawCourts
      .map((court, index): ExtractedCourt => {
        const courtNumber = normalizeInteger(court.courtNumber) ?? index + 1;
        return {
          courtNumber,
          courtName: normalizeTextValue(court.courtName),
          direction: court.direction === 'VERTICAL' ? 'VERTICAL' : 'HORIZONTAL',
        };
      })
      .filter((court) => court.courtNumber > 0);
    return courts.length > 0 ? courts : undefined;
  }

  if (!Array.isArray(courtNames) || courtNames.length === 0) return undefined;
  const courts = courtNames
    .map((name, index): ExtractedCourt | null => {
      const courtName = normalizeTextValue(String(name));
      if (!courtName) return null;
      const numericCourt = /^\d+$/.test(courtName)
        ? Number.parseInt(courtName, 10)
        : undefined;
      return {
        courtNumber: numericCourt ?? index + 1,
        courtName,
        direction: 'HORIZONTAL' as const,
      };
    })
    .filter((court): court is ExtractedCourt => court !== null);

  return courts.length > 0 ? courts : undefined;
}

export function buildLocationFallback(
  location?: string,
  venue?: ExtractedVenue
): string | undefined {
  if (location) return location;
  if (venue?.name && venue.address) return `${venue.name}, ${venue.address}`;
  return venue?.address || venue?.name;
}

export function canonicalVenue(venue: VenueMatch): ExtractedVenue {
  return {
    name: venue.name,
    address: venue.address,
    district: venue.district ?? undefined,
    city: venue.city ?? undefined,
    newAddress: venue.newAddress ?? undefined,
    newDistrict: venue.newDistrict ?? undefined,
    newCity: venue.newCity ?? undefined,
  };
}

export function normalizeExtractedSession(
  raw: RawExtractedSession
): ExtractedSessionDto {
  const startTime = normalizeDateTime(raw.startTime);
  const endTime = normalizeDateTime(raw.endTime);
  const durationFromTime = calculateDurationMinutes(startTime, endTime);
  const requiredLevels = normalizeRequiredLevels(raw.requiredLevels);
  const courtNames = Array.isArray(raw.courtNames)
    ? raw.courtNames
        .map((name) => normalizeTextValue(String(name)))
        .filter((name): name is string => Boolean(name))
    : undefined;
  const courts = normalizeCourts(raw.courts, raw.courtNames);
  const venue = normalizeVenue(raw.venue);
  const location = buildLocationFallback(
    normalizeTextValue(raw.location),
    venue
  );
  const sessionDuration =
    durationFromTime ?? normalizeInteger(raw.sessionDuration);
  const numberOfCourts = courts?.length ?? normalizeInteger(raw.numberOfCourts);
  const feeType =
    raw.feeConfig?.feeType === 'SPLIT_EVENLY' ? 'SPLIT_EVENLY' : 'FIXED';
  const maleFee = normalizeMoney(raw.feeConfig?.maleFee);
  const femaleFee = normalizeMoney(raw.feeConfig?.femaleFee);
  const feeNotes = normalizeTextValue(raw.feeConfig?.notes);
  const hasFee =
    raw.feeConfig &&
    (raw.feeConfig.feeType ||
      maleFee !== undefined ||
      femaleFee !== undefined ||
      feeNotes);

  return {
    isRecruitmentPost: raw.isRecruitmentPost === true,
    nonRecruitmentReason: normalizeTextValue(raw.nonRecruitmentReason),
    name: normalizeTextValue(raw.name),
    sportType: isSportType(raw.sportType) ? raw.sportType : undefined,
    description: normalizeTextValue(raw.description),
    notes: normalizeTextValue(raw.notes),
    location,
    hostName: normalizeTextValue(raw.hostName),
    hostPhone: normalizePhone(raw.hostPhone),
    startTime,
    endTime,
    sessionDuration,
    maxPlayersPerCourt:
      normalizeInteger(raw.maxPlayersPerCourt) ?? DEFAULT_MAX_PLAYERS_PER_COURT,
    requiredLevels,
    venue,
    // Deliberately unset here. extractSessionFromArticle() fills it in only
    // after findMatchingVenue() confirms a row in our own Venue table.
    venueId: undefined,
    numberOfCourts,
    courts,
    courtNames,
    shuttlecock: normalizeTextValue(raw.shuttlecock),
    defaultMatchType:
      raw.defaultMatchType === 'SINGLES' || raw.defaultMatchType === 'DOUBLES'
        ? raw.defaultMatchType
        : undefined,
    feeConfig: hasFee
      ? {
          feeType,
          maleFee,
          femaleFee,
          notes: feeNotes,
        }
      : undefined,
  };
}
