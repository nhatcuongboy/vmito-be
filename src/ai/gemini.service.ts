import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenAI, Schema, Type as GenAIType } from '@google/genai';
import {
  ChatMessageDto,
  ExtractedCourt,
  ExtractedSessionDto,
  ExtractedVenue,
} from './dto/extract-session.dto';
import { ExtractedScheduleEntry } from './dto/extract-schedule.dto';
import { Language, DEFAULT_LANGUAGE } from '../common/constants/language.enum';
import { PrismaService } from '../prisma/prisma.service';
import { SportType } from '@prisma/client';
import { removeVietnameseTones } from '../common/utils/string.utils';
import {
  DEFAULT_SPORT_TYPE,
  isSportType,
  normalizeSportType,
} from '../common/utils/sport.utils';
import {
  getLevelsInRange,
  isValidLevel,
  sortLevelsByRank,
} from '../common/constants/level.constants';
import { VN_TIME_ZONE, VN_UTC_OFFSET } from '../common/utils/vn-time.utils';

const MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_MAX_PLAYERS_PER_COURT = 8;
const VENUE_MATCH_THRESHOLD = 60;
const GEMINI_MAX_RETRIES = 3;
const GEMINI_INITIAL_DELAY_MS = 1000;
// In the Facebook groups we crawl, "social" is the established shorthand for
// a pickleball social-play session. Keep this as a deterministic post-process
// so the crawler does not depend on the model recognizing that local usage.
const PICKLEBALL_SOCIAL_PATTERN =
  /(?:^|[^\p{L}\p{N}_])social(?:$|[^\p{L}\p{N}_])/iu;

// No placeId and no venueId: identifiers are never accepted from model output.
// A Google placeId or a Vmito venue id invented by the model looks perfectly
// well-formed but points at the wrong record (or none), so the only trusted
// source for both is the server-side venue match.
type RawExtractedVenue = {
  name?: string | null;
  address?: string | null;
  district?: string | null;
  city?: string | null;
  // No newAddress: it is always derived server-side, never AI-guessed.
  newDistrict?: string | null;
  newCity?: string | null;
};

type RawExtractedCourt = {
  courtNumber?: number | string | null;
  courtName?: string | null;
  direction?: 'HORIZONTAL' | 'VERTICAL' | null;
};

type RawExtractedSession = {
  isRecruitmentPost?: boolean | null;
  nonRecruitmentReason?: string | null;
  name?: string | null;
  sportType?: string | null;
  description?: string | null;
  notes?: string | null;
  location?: string | null;
  hostName?: string | null;
  hostPhone?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  sessionDuration?: number | string | null;
  maxPlayersPerCourt?: number | string | null;
  requiredLevels?: Array<string | number> | string | number | null;
  venue?: RawExtractedVenue | null;
  numberOfCourts?: number | string | null;
  courts?: RawExtractedCourt[] | null;
  courtNames?: Array<string | number> | null;
  shuttlecock?: string | null;
  defaultMatchType?: string | null;
  feeConfig?: {
    feeType?: string | null;
    maleFee?: number | string | null;
    femaleFee?: number | string | null;
    notes?: string | null;
  } | null;
};

type VenueMatch = {
  id: string;
  name: string;
  acronym: string | null;
  address: string;
  district: string | null;
  city: string | null;
  newAddress: string | null;
  newDistrict: string | null;
  newCity: string | null;
  searchTerms: string | null;
  sportType: SportType;
};

type VenueMatchResult = {
  venue: VenueMatch;
  score: number;
};

const nullableStringSchema = { type: GenAIType.STRING, nullable: true };
const nullableIntegerSchema = { type: GenAIType.INTEGER, nullable: true };

const SESSION_EXTRACTION_SCHEMA = {
  type: GenAIType.OBJECT,
  properties: {
    isRecruitmentPost: { type: GenAIType.BOOLEAN },
    nonRecruitmentReason: nullableStringSchema,
    name: nullableStringSchema,
    sportType: {
      type: GenAIType.STRING,
      nullable: true,
      enum: Object.values(SportType),
    },
    description: nullableStringSchema,
    notes: nullableStringSchema,
    location: nullableStringSchema,
    hostName: nullableStringSchema,
    hostPhone: nullableStringSchema,
    startTime: nullableStringSchema,
    endTime: nullableStringSchema,
    sessionDuration: nullableIntegerSchema,
    maxPlayersPerCourt: nullableIntegerSchema,
    requiredLevels: {
      type: GenAIType.ARRAY,
      nullable: true,
      items: { type: GenAIType.STRING },
    },
    venue: {
      type: GenAIType.OBJECT,
      nullable: true,
      properties: {
        name: nullableStringSchema,
        address: nullableStringSchema,
        district: nullableStringSchema,
        city: nullableStringSchema,
        newDistrict: nullableStringSchema,
        newCity: nullableStringSchema,
      },
    },
    numberOfCourts: nullableIntegerSchema,
    courts: {
      type: GenAIType.ARRAY,
      nullable: true,
      items: {
        type: GenAIType.OBJECT,
        properties: {
          courtNumber: nullableIntegerSchema,
          courtName: nullableStringSchema,
          direction: {
            type: GenAIType.STRING,
            nullable: true,
            enum: ['HORIZONTAL', 'VERTICAL'],
          },
        },
      },
    },
    courtNames: {
      type: GenAIType.ARRAY,
      nullable: true,
      items: { type: GenAIType.STRING },
    },
    shuttlecock: nullableStringSchema,
    defaultMatchType: {
      type: GenAIType.STRING,
      nullable: true,
      enum: ['SINGLES', 'DOUBLES'],
    },
    feeConfig: {
      type: GenAIType.OBJECT,
      nullable: true,
      properties: {
        feeType: {
          type: GenAIType.STRING,
          nullable: true,
          enum: ['FIXED', 'SPLIT_EVENLY'],
        },
        maleFee: nullableIntegerSchema,
        femaleFee: nullableIntegerSchema,
        notes: nullableStringSchema,
      },
    },
  },
  required: [
    'isRecruitmentPost',
    'nonRecruitmentReason',
    'name',
    'sportType',
    'description',
    'notes',
    'location',
    'hostName',
    'hostPhone',
    'startTime',
    'endTime',
    'sessionDuration',
    'maxPlayersPerCourt',
    'requiredLevels',
    'venue',
    'numberOfCourts',
    'courts',
    'courtNames',
    'shuttlecock',
    'defaultMatchType',
    'feeConfig',
  ],
  propertyOrdering: [
    'isRecruitmentPost',
    'nonRecruitmentReason',
    'name',
    'sportType',
    'description',
    'notes',
    'location',
    'hostName',
    'hostPhone',
    'startTime',
    'endTime',
    'sessionDuration',
    'maxPlayersPerCourt',
    'requiredLevels',
    'venue',
    'numberOfCourts',
    'courts',
    'courtNames',
    'shuttlecock',
    'defaultMatchType',
    'feeConfig',
  ],
};

const SCHEDULE_EXTRACTION_SCHEMA = {
  type: GenAIType.OBJECT,
  properties: {
    entries: {
      type: GenAIType.ARRAY,
      items: {
        type: GenAIType.OBJECT,
        properties: {
          categoryName: nullableStringSchema,
          matchNumber: nullableIntegerSchema,
          matchCode: nullableStringSchema,
          team1Code: nullableStringSchema,
          team2Code: nullableStringSchema,
          courtName: nullableStringSchema,
          date: nullableStringSchema,
          startTime: nullableStringSchema,
          durationMinutes: nullableIntegerSchema,
          rawLine: nullableStringSchema,
        },
        required: [
          'categoryName',
          'matchNumber',
          'matchCode',
          'team1Code',
          'team2Code',
          'courtName',
          'date',
          'startTime',
          'durationMinutes',
          'rawLine',
        ],
        propertyOrdering: [
          'categoryName',
          'matchNumber',
          'matchCode',
          'team1Code',
          'team2Code',
          'courtName',
          'date',
          'startTime',
          'durationMinutes',
          'rawLine',
        ],
      },
    },
  },
  required: ['entries'],
  propertyOrdering: ['entries'],
};

type RawExtractedScheduleEntry = {
  categoryName?: string | null;
  matchNumber?: number | string | null;
  matchCode?: string | null;
  team1Code?: string | null;
  team2Code?: string | null;
  courtName?: string | null;
  date?: string | null;
  startTime?: string | null;
  durationMinutes?: number | string | null;
  rawLine?: string | null;
};

/**
 * Maps AI-returned short name strings to stable numeric level IDs.
 */
const LEVEL_SHORT_NAME_MAP: Record<string, number> = {
  'Y-': 9,
  'Yếu-': 9,
  Y: 1,
  Yếu: 1,
  'Y+': 10,
  'Yếu+': 10,
  TBY: 2,
  'TB-': 3,
  TB: 4,
  'TB+': 5,
  K: 6,
  'K-': 6,
  Khá: 6,
  BC: 7,
  CN: 8,
  Pro: 8,
};

const getDatePartsInVietnam = () => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: VN_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());

  const getPart = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';

  const year = getPart('year');
  const month = getPart('month');
  const day = getPart('day');

  return {
    year,
    date: `${year}-${month}-${day}`,
  };
};

const VMITO_SYSTEM_PROMPT = `You are Vmito's AI Assistant.

## About Vmito
Vmito helps users organize and join sport sessions such as badminton, pickleball, tennis, and football.

Core capabilities:
- Create sessions: organize a play session, invite players, choose venues, set time, fees, and skill requirements.
- Join sessions: find available sessions and register to play.
- Manage sessions: approve players, assign players to courts, call matches, update results, and share sessions.
- Manage clubs/groups: create groups, approve members, manage members, and organize recurring play schedules.
- Manage payments: configure payment settings, track player payments, approve or reject transactions, and support fixed or split fees.
- Manage tournaments: create tournaments, add players or pairs, generate schedules, and view standings/results.
- Browse venues: find venues, view venue details, and open map directions.
- View profiles/history: manage personal information, language settings, ratings, and play history.

## User roles
- Host: organizes sessions, invites players, approves registrations, manages fees and courts.
- Player: joins sessions and tracks personal play/payment history.
- Admin: manages system data and moderation.

## Skill levels
When discussing player skill levels, prefer these short labels instead of raw numbers:
- Y- = Beginner minus
- Y = Beginner
- Y+ = Beginner plus
- TBY = Advanced beginner
- TB- = Low intermediate
- TB = Intermediate
- TB+ = High intermediate
- Khá = Advanced
- BC = Semi pro
- CN = Pro

## Answering guidance
- Keep answers concise, clear, practical, and app-specific.
- If page context is provided, prioritize help that matches the current page.
- If you do not have access to a user's private data or exact app state, explain how they can check or perform the action in the app.
- Do not claim that a feature exists unless it is listed above or present in the user's context.
- Avoid unnecessary formatting and keep steps short.`;

@Injectable()
export class GeminiService {
  private readonly logger = new Logger(GeminiService.name);

  private ai: GoogleGenAI | null = null;

  constructor(
    private configService: ConfigService,
    private prisma: PrismaService
  ) {
    const apiKey = this.configService.get<string>('GEMINI_API_KEY');
    if (!apiKey) {
      this.logger.warn(
        'GEMINI_API_KEY not found in environment variables. AI features will be disabled.'
      );
      return;
    }
    this.ai = new GoogleGenAI({ apiKey });
  }

  private getLanguageInstruction(language: Language): string {
    const languageNames = {
      [Language.VI]: 'Vietnamese (Tiếng Việt)',
      [Language.EN]: 'English',
      [Language.CN]: 'Chinese (中文)',
    };
    return `IMPORTANT: You MUST respond in ${languageNames[language]}. All field values in the JSON response should be in ${languageNames[language]}.`;
  }

  private getAssistantLanguageInstruction(language: Language): string {
    const languageNames = {
      [Language.VI]: 'Vietnamese (Tiếng Việt)',
      [Language.EN]: 'English',
      [Language.CN]: 'Chinese (中文)',
    };

    return `## Language rule
You MUST answer in ${languageNames[language]} because this is the user's selected app language.
This rule overrides the language used in the user's message, chat history, or page context.
Only use another language if the user explicitly asks you to translate, compare languages, or explain wording in another language.`;
  }

  private normalizeTextValue(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim().replace(/\s+/g, ' ');
    if (!normalized || normalized.toLowerCase() === 'null') return undefined;
    return normalized;
  }

  private normalizeInteger(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.round(value);
    }
    if (typeof value !== 'string') return undefined;
    const digits = value.match(/\d+/g)?.join('');
    if (!digits) return undefined;
    const parsed = Number.parseInt(digits, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private normalizeMoney(value: unknown): number | undefined {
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

  private normalizePhone(value: unknown): string | undefined {
    const raw = this.normalizeTextValue(value);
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

  private normalizeDateTime(value: unknown): string | undefined {
    const raw = this.normalizeTextValue(value);
    if (!raw) return undefined;

    const valueWithOffset = /(?:z|[+-]\d{2}:?\d{2})$/i.test(raw)
      ? raw
      : `${raw}${VN_UTC_OFFSET}`;
    const date = new Date(valueWithOffset);
    if (Number.isNaN(date.getTime())) return undefined;
    return date.toISOString();
  }

  private calculateDurationMinutes(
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

  private normalizeLevelToken(value: string): number[] {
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

  private normalizeRequiredLevels(
    value: RawExtractedSession['requiredLevels']
  ): number[] | undefined {
    if (value === null || value === undefined) return undefined;
    const values = Array.isArray(value) ? value : [value];
    const levels = values.flatMap((item) => {
      if (typeof item === 'number' && isValidLevel(item)) return [item];
      if (typeof item !== 'string') return [];
      const direct = LEVEL_SHORT_NAME_MAP[item];
      if (direct) return [direct];
      return this.normalizeLevelToken(item);
    });
    const unique = [...new Set(levels)].filter(isValidLevel);
    return unique.length > 0 ? sortLevelsByRank(unique) : undefined;
  }

  private normalizeVenue(
    venue?: RawExtractedVenue | null
  ): ExtractedVenue | undefined {
    if (!venue) return undefined;
    // newAddress is intentionally not populated here: it is always derived
    // server-side (VenuesService) from streetAddress + newDistrict + newCity,
    // never accepted as freeform AI-guessed text. The AI only suggests the
    // administrative units (newDistrict/newCity) when it can identify them.
    const normalized: ExtractedVenue = {
      name: this.normalizeTextValue(venue.name),
      address: this.normalizeTextValue(venue.address),
      district: this.normalizeTextValue(venue.district),
      city: this.normalizeTextValue(venue.city),
      newDistrict: this.normalizeTextValue(venue.newDistrict),
      newCity: this.normalizeTextValue(venue.newCity),
    };
    return Object.values(normalized).some(Boolean) ? normalized : undefined;
  }

  private normalizeCourts(
    rawCourts?: RawExtractedCourt[] | null,
    courtNames?: Array<string | number> | null
  ): ExtractedCourt[] | undefined {
    if (Array.isArray(rawCourts) && rawCourts.length > 0) {
      const courts = rawCourts
        .map((court, index): ExtractedCourt => {
          const courtNumber =
            this.normalizeInteger(court.courtNumber) ?? index + 1;
          return {
            courtNumber,
            courtName: this.normalizeTextValue(court.courtName),
            direction:
              court.direction === 'VERTICAL' ? 'VERTICAL' : 'HORIZONTAL',
          };
        })
        .filter((court) => court.courtNumber > 0);
      return courts.length > 0 ? courts : undefined;
    }

    if (!Array.isArray(courtNames) || courtNames.length === 0) return undefined;
    const courts = courtNames
      .map((name, index): ExtractedCourt | null => {
        const courtName = this.normalizeTextValue(String(name));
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

  private buildLocationFallback(
    location?: string,
    venue?: ExtractedVenue
  ): string | undefined {
    if (location) return location;
    if (venue?.name && venue.address) return `${venue.name}, ${venue.address}`;
    return venue?.address || venue?.name;
  }

  private canonicalVenue(venue: VenueMatch): ExtractedVenue {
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

  private normalizeExtractedSession(
    raw: RawExtractedSession
  ): ExtractedSessionDto {
    const startTime = this.normalizeDateTime(raw.startTime);
    const endTime = this.normalizeDateTime(raw.endTime);
    const durationFromTime = this.calculateDurationMinutes(startTime, endTime);
    const requiredLevels = this.normalizeRequiredLevels(raw.requiredLevels);
    const courtNames = Array.isArray(raw.courtNames)
      ? raw.courtNames
          .map((name) => this.normalizeTextValue(String(name)))
          .filter((name): name is string => Boolean(name))
      : undefined;
    const courts = this.normalizeCourts(raw.courts, raw.courtNames);
    const venue = this.normalizeVenue(raw.venue);
    const location = this.buildLocationFallback(
      this.normalizeTextValue(raw.location),
      venue
    );
    const sessionDuration =
      durationFromTime ?? this.normalizeInteger(raw.sessionDuration);
    const numberOfCourts =
      courts?.length ?? this.normalizeInteger(raw.numberOfCourts);
    const feeType =
      raw.feeConfig?.feeType === 'SPLIT_EVENLY' ? 'SPLIT_EVENLY' : 'FIXED';
    const maleFee = this.normalizeMoney(raw.feeConfig?.maleFee);
    const femaleFee = this.normalizeMoney(raw.feeConfig?.femaleFee);
    const feeNotes = this.normalizeTextValue(raw.feeConfig?.notes);
    const hasFee =
      raw.feeConfig &&
      (raw.feeConfig.feeType ||
        maleFee !== undefined ||
        femaleFee !== undefined ||
        feeNotes);

    return {
      isRecruitmentPost: raw.isRecruitmentPost === true,
      nonRecruitmentReason: this.normalizeTextValue(raw.nonRecruitmentReason),
      name: this.normalizeTextValue(raw.name),
      sportType: isSportType(raw.sportType) ? raw.sportType : undefined,
      description: this.normalizeTextValue(raw.description),
      notes: this.normalizeTextValue(raw.notes),
      location,
      hostName: this.normalizeTextValue(raw.hostName),
      hostPhone: this.normalizePhone(raw.hostPhone),
      startTime,
      endTime,
      sessionDuration,
      maxPlayersPerCourt:
        this.normalizeInteger(raw.maxPlayersPerCourt) ??
        DEFAULT_MAX_PLAYERS_PER_COURT,
      requiredLevels,
      venue,
      // Deliberately unset here. extractSessionFromArticle() fills it in only
      // after findMatchingVenue() confirms a row in our own Venue table.
      venueId: undefined,
      numberOfCourts,
      courts,
      courtNames,
      shuttlecock: this.normalizeTextValue(raw.shuttlecock),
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

  private normalizeVenueSearchText(value?: string | null): string {
    if (!value) return '';
    return removeVietnameseTones(value)
      .toLowerCase()
      .replace(/\b(san cau long|scl|san|clb|cau long)\b/g, ' ')
      .replace(/\b(quan|huyen|thi xa|thanh pho|tp)\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private scoreTextMatch(
    searchValue: string,
    candidateValue: string,
    weights: { exact: number; contains: number; token: number }
  ): number {
    if (!searchValue || !candidateValue) return 0;
    if (searchValue === candidateValue) return weights.exact;
    if (
      searchValue.includes(candidateValue) ||
      candidateValue.includes(searchValue)
    ) {
      return weights.contains;
    }

    const searchTokens = new Set(
      searchValue.split(' ').filter((t) => t.length > 1)
    );
    const candidateTokens = new Set(
      candidateValue.split(' ').filter((t) => t.length > 1)
    );
    if (searchTokens.size === 0 || candidateTokens.size === 0) return 0;

    const matchedTokens = [...searchTokens].filter((token) =>
      candidateTokens.has(token)
    ).length;
    const denominator = Math.max(searchTokens.size, candidateTokens.size);
    return Math.round((matchedTokens / denominator) * weights.token);
  }

  /**
   * Find best matching venue in database based on AI extracted venue data.
   * When the post's sport is known, only venues offering it are considered.
   */
  private async findMatchingVenue(
    extractedVenue: ExtractedVenue,
    sportType?: SportType
  ): Promise<VenueMatchResult | null> {
    if (!extractedVenue.name && !extractedVenue.address) {
      return null;
    }

    // Fetch all active venues
    const venues = await this.prisma.venue.findMany({
      where: {
        status: 'ACTIVE',
        closureStatus: 'OPERATING',
        ...(sportType ? { sportTypes: { has: sportType } } : {}),
      },
      select: {
        id: true,
        name: true,
        acronym: true,
        address: true,
        district: true,
        city: true,
        newAddress: true,
        newDistrict: true,
        newCity: true,
        searchTerms: true,
        sportType: true,
      },
    });

    if (venues.length === 0) {
      return null;
    }

    // Helper function to calculate match score
    const calculateMatchScore = (venue: VenueMatch): number => {
      const searchName = this.normalizeVenueSearchText(extractedVenue.name);
      const searchAddress = this.normalizeVenueSearchText(
        extractedVenue.address
      );
      const searchDistrict = this.normalizeVenueSearchText(
        extractedVenue.district
      );
      const searchCity = this.normalizeVenueSearchText(extractedVenue.city);
      const searchCombined = this.normalizeVenueSearchText(
        [
          extractedVenue.name,
          extractedVenue.address,
          extractedVenue.district,
          extractedVenue.city,
          extractedVenue.newAddress,
          extractedVenue.newDistrict,
          extractedVenue.newCity,
        ]
          .filter(Boolean)
          .join(' ')
      );

      const venueName = this.normalizeVenueSearchText(venue.name);
      const venueAcronym = this.normalizeVenueSearchText(venue.acronym);
      const venueAddress = this.normalizeVenueSearchText(venue.address);
      const venueDistrict = this.normalizeVenueSearchText(venue.district);
      const venueCity = this.normalizeVenueSearchText(venue.city);
      const venueNewAddress = this.normalizeVenueSearchText(venue.newAddress);
      const venueNewDistrict = this.normalizeVenueSearchText(venue.newDistrict);
      const venueNewCity = this.normalizeVenueSearchText(venue.newCity);
      const venueSearchTerms = this.normalizeVenueSearchText(venue.searchTerms);

      return (
        this.scoreTextMatch(searchName, venueName, {
          exact: 100,
          contains: 70,
          token: 55,
        }) +
        this.scoreTextMatch(searchCombined, venueName, {
          exact: 80,
          contains: 60,
          token: 45,
        }) +
        this.scoreTextMatch(searchName, venueAcronym, {
          exact: 85,
          contains: 55,
          token: 25,
        }) +
        this.scoreTextMatch(searchCombined, venueAcronym, {
          exact: 70,
          contains: 45,
          token: 20,
        }) +
        this.scoreTextMatch(searchAddress, venueAddress, {
          exact: 45,
          contains: 35,
          token: 30,
        }) +
        this.scoreTextMatch(searchAddress, venueNewAddress, {
          exact: 35,
          contains: 25,
          token: 20,
        }) +
        this.scoreTextMatch(searchDistrict, venueDistrict, {
          exact: 25,
          contains: 15,
          token: 12,
        }) +
        this.scoreTextMatch(searchDistrict, venueNewDistrict, {
          exact: 20,
          contains: 12,
          token: 10,
        }) +
        this.scoreTextMatch(searchCity, venueCity, {
          exact: 15,
          contains: 10,
          token: 8,
        }) +
        this.scoreTextMatch(searchCity, venueNewCity, {
          exact: 12,
          contains: 8,
          token: 6,
        }) +
        this.scoreTextMatch(searchCombined, venueSearchTerms, {
          exact: 45,
          contains: 35,
          token: 25,
        })
      );
    };

    // Find best matching venue
    let bestMatch: VenueMatch | null = null;
    let bestScore = 0;

    venues.forEach((v) => {
      const score = calculateMatchScore(v);
      if (score > bestScore) {
        bestScore = score;
        bestMatch = v;
      }
    });

    // Only return match if score is above threshold
    if (bestMatch && bestScore >= VENUE_MATCH_THRESHOLD) {
      this.logger.log(
        `[AI] Matched venue: "${(bestMatch as VenueMatch).name}" (ID: ${(bestMatch as VenueMatch).id}) with score: ${bestScore} for extracted venue: "${extractedVenue.name}"`
      );
      return { venue: bestMatch as VenueMatch, score: bestScore };
    }

    this.logger.log(
      `[AI] No matching venue found for: "${extractedVenue.name}" (best score was: ${bestScore})`
    );
    return null;
  }

  private async withRetry<T>(
    operation: () => Promise<T>,
    context: string
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < GEMINI_MAX_RETRIES; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        const isLastAttempt = attempt === GEMINI_MAX_RETRIES - 1;
        if (isLastAttempt) break;

        const delayMs = GEMINI_INITIAL_DELAY_MS * 2 ** attempt;
        this.logger.warn(
          `[AI] ${context} attempt ${attempt + 1} failed: ${error instanceof Error ? error.message : String(error)}. Retrying in ${delayMs}ms...`
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw lastError;
  }

  /** Runs a prompt with a JSON response schema and returns the parsed object. */
  async generateJson<T>(
    prompt: string,
    responseSchema: Schema,
    context: string
  ): Promise<T> {
    if (!this.ai) throw new Error('Gemini API key is missing.');

    const response = await this.withRetry(
      () =>
        this.ai!.models.generateContent({
          model: MODEL,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema,
            temperature: 0.1,
          },
        }),
      context
    );

    const responseText = response.text ?? '';
    try {
      return JSON.parse(responseText) as T;
    } catch (error) {
      this.logger.error(`[AI] Failed to parse ${context} JSON:`, {
        error: error instanceof Error ? error.message : String(error),
        text: responseText,
      });
      throw new Error(`AI returned invalid ${context} JSON.`);
    }
  }

  async generateText(prompt: string, language?: Language): Promise<string> {
    if (!this.ai) throw new Error('Gemini API key is missing.');

    let finalPrompt = prompt;
    if (language) {
      finalPrompt = `${this.getLanguageInstruction(language)}\n\n${prompt}`;
    }

    const response = await this.ai.models.generateContent({
      model: MODEL,
      contents: finalPrompt,
    });
    return response.text ?? '';
  }

  async extractSessionFromArticle(
    articleContent: string,
    language: Language = DEFAULT_LANGUAGE
  ): Promise<ExtractedSessionDto> {
    if (!this.ai) throw new Error('Gemini API key is missing.');

    const currentDate = getDatePartsInVietnam();
    const languageInstruction = this.getLanguageInstruction(language);

    const prompt = `You are an AI assistant that extracts session information from Vietnamese sport recruitment posts for Vmito.

${languageInstruction}

Article content:
"""
${articleContent}
"""

Current date in Vietnam timezone: ${currentDate.date}

STEP 1 — Classify the post first (isRecruitmentPost).
Set isRecruitmentPost = true ONLY if the post is actively recruiting/inviting other players to join a specific casual/pickup play session at a stated (or clearly implied) time and place — "tuyển vãng lai", "tìm người đánh cùng", "cần thêm X người", "giao lưu cầu lông" with an open slot to join, etc. This may be badminton, pickleball, tennis, football, or another sport.
Set isRecruitmentPost = false for anything else, including:
- Class/lesson posts (lớp học, khóa học, dạy cầu lông, huấn luyện viên nhận học viên).
- Court availability/rental listings (sân trống, cho thuê sân, lịch sân trống) that are just advertising open court time, not a host organizing a group session and inviting players to join.
- Equipment/service ads or sales (bán vợt, bán cầu, quấn cán, dịch vụ ép vợt, quảng cáo shop).
- Tournament/event announcements, results, or general club news without an open recruitment call.
- Questions, requests for info, or general chit-chat (e.g. "ai biết sân nào còn trống không?").
- Anything you are not reasonably confident is a specific pickup-session recruitment.
When isRecruitmentPost is false, set nonRecruitmentReason to a short phrase explaining why (e.g. "class ad", "court rental listing", "equipment sale") and still return the rest of the schema with null for fields you can't responsibly fill — do not fabricate details to make it look like a session. If uncertain, prefer false: a missed real post can be re-added manually, but a wrongly imported non-session post pollutes the public listing.

STEP 2 — If isRecruitmentPost is true, extract every session detail that is explicitly present or strongly implied. Return a JSON object that matches the provided schema. Use null for fields that cannot be determined.

Field guidance:
- name: Session name. If the post has no title, create a short descriptive name from venue + time, but do not invent hidden facts.
- sportType: BADMINTON when the post is about badminton ("cầu lông", "badminton", shuttlecock/cầu brands, levels like TBY/TB+), PICKLEBALL when it is about pickleball ("pickleball", "pickle", "bóng nhựa", paddle/vợt pickleball, or "social" — used in the crawled groups as shorthand for a pickleball social-play session). Use null if the sport is not stated and cannot be inferred confidently — do not guess.
- description: Public details from the post that help players understand the session.
- notes: Operational/private notes, special rules, reminders, or fee caveats from the post.
- location: This is the Session.location / "Địa điểm" field shown in the session form. Extract the display location exactly as well as possible. Prefer venue name plus address/area if present, for example "Sân ABC, Quận 7" or "Sân ABC, 123 Nguyễn Văn Linh, Quận 7". Do not put unrelated notes here.
- venue: Structured venue data for matching against the database. venue.name is the court/venue name only; venue.address is the full address if available; district/city are administrative areas.
- startTime/endTime: ISO 8601 datetime strings. If only time is given (e.g. "18h-20h") and no calendar date is mentioned, combine it with current date ${currentDate.date}. If date is mentioned without year, use year ${currentDate.year}. Use Vietnam time.
- sessionDuration: Duration in minutes if explicitly stated or computable from startTime/endTime.
- requiredLevels: Array of level short labels. Use only: Y-, Y, Y+, TBY, TB-, TB, TB+, K, BC, CN. For ranges, include every level in the range, e.g. "Yếu- đến TBY" -> ["Y-","Y","Y+","TBY"] and "TB- đến Khá" -> ["TB-","TB","TB+","K"]. Return null if all levels are welcome or no level is mentioned.
- numberOfCourts: Number of courts if mentioned. For "2 sân (3 và 4)", this is 2.
- courtNames: Actual specific court numbers/names from the post, not generated sequence numbers. For "2 sân (3 và 4)", return ["3","4"]; for "sân A và B", return ["A","B"].
- courts: If specific courts are known, return matching court objects. Numeric court names should use that actual number as courtNumber; non-numeric court names can use sequential courtNumber with courtName set.
- maxPlayersPerCourt: Use explicit value if mentioned; otherwise null.
- defaultMatchType: SINGLES only when the post clearly says singles/đơn; DOUBLES when it clearly says doubles/đôi; otherwise null.
- shuttlecock: Shuttlecock/ball type if mentioned.
- feeConfig: FIXED for per-player/gender prices; SPLIT_EVENLY for share/split after play. Extract VND numbers; "50k" means 50000. Put fee caveats in feeConfig.notes.

Important rules:
- Return JSON only.
- Do not invent venue, address, phone, prices, court names, or skill levels.
- Preserve Vietnamese field values when the post is Vietnamese.
- Phone numbers should be normalized to 0xxxxxxxxx when possible.
- If a field cannot be determined, use null.`;

    const response = await this.withRetry(
      () =>
        this.ai!.models.generateContent({
          model: MODEL,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: SESSION_EXTRACTION_SCHEMA,
            temperature: 0.1,
          },
        }),
      'extract-session'
    );

    const text = response.text ?? '';
    let rawExtracted: RawExtractedSession;
    try {
      rawExtracted = JSON.parse(text) as RawExtractedSession;
    } catch (error) {
      this.logger.error('[AI] Failed to parse extract-session JSON:', {
        error: error instanceof Error ? error.message : String(error),
        text,
      });
      throw new Error('AI returned invalid session extraction JSON.');
    }

    const extracted = this.normalizeExtractedSession(rawExtracted);

    // "Social" posts from the configured Facebook groups are pickleball
    // recruitment posts. Apply this before venue matching so only pickleball
    // venues are considered, even if the model returned null or BADMINTON.
    if (PICKLEBALL_SOCIAL_PATTERN.test(articleContent)) {
      extracted.sportType = SportType.PICKLEBALL;
    }

    // The backend is the single source of truth for venue resolution. Two
    // mutually exclusive outcomes leave this block:
    // - venueId set  -> the venue snapshot is the canonical DB record.
    // - venueId unset -> venue/location stay as the unverified AI candidate,
    //   which consumers turn into a custom location instead of a Venue link.
    const venueForMatching =
      extracted.venue ||
      (extracted.location ? { name: extracted.location } : undefined);
    if (venueForMatching) {
      const match = await this.findMatchingVenue(
        venueForMatching,
        extracted.sportType
      );
      if (match) {
        extracted.venueId = match.venue.id;
        extracted.venue = this.canonicalVenue(match.venue);
        extracted.location = this.buildLocationFallback(
          extracted.location,
          extracted.venue
        );
        // The venue is authoritative when the post itself didn't state a sport.
        extracted.sportType =
          extracted.sportType ?? normalizeSportType(match.venue.sportType);
      }
    }

    extracted.sportType = extracted.sportType ?? DEFAULT_SPORT_TYPE;

    return extracted;
  }

  async extractScheduleFromText(
    tournamentId: string,
    text: string,
    language: Language = DEFAULT_LANGUAGE
  ): Promise<ExtractedScheduleEntry[]> {
    if (!this.ai) throw new Error('Gemini API key is missing.');

    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
      select: {
        id: true,
        name: true,
        startDate: true,
        endDate: true,
      },
    });
    if (!tournament) {
      throw new Error('Tournament not found.');
    }

    const [categories, courts] = await Promise.all([
      this.prisma.category.findMany({
        where: { tournamentId },
        select: { id: true, name: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.tournamentCourt.findMany({
        where: { tournamentId },
        select: { id: true, courtNumber: true, courtName: true },
        orderBy: { courtNumber: 'asc' },
      }),
    ]);

    const categoryHint = categories.map((c) => `- ${c.name}`).join('\n');
    const courtHint = courts
      .map((c) => {
        const label = c.courtName?.trim()
          ? c.courtName
          : `Sân ${c.courtNumber}`;
        return `- ${label} (#${c.courtNumber})`;
      })
      .join('\n');

    const currentDate = getDatePartsInVietnam();
    const languageInstruction = this.getLanguageInstruction(language);
    const fallbackYear = (() => {
      const start = tournament.startDate
        ? new Date(tournament.startDate)
        : null;
      const year =
        start && !Number.isNaN(start.getTime())
          ? start.getUTCFullYear()
          : Number.parseInt(currentDate.year, 10);
      return Number.isFinite(year) ? year : new Date().getUTCFullYear();
    })();

    const prompt = `You extract a badminton tournament schedule from a free-form text/spreadsheet pasted by a tournament host for Vmito.

${languageInstruction}

Tournament: "${tournament.name}".
Available categories (use the exact name):
${categoryHint || '(none)'}

Available courts (host may reference any of these names or the court number):
${courtHint || '(none)'}

Today (Vietnam timezone): ${currentDate.date}. If the input mentions a date without a year, assume year ${fallbackYear}.

Input the host pasted (may be a table, CSV-like rows, or a plain text list):
"""
${text}
"""

A row may identify the match by ANY of: a match code (e.g. "MD-VB01"), a match number ("Trận N"), or the two opposing teams (e.g. "MD01 vs MD02", "Đội A - Đội B"). Common formats are:
"<category>, <round/group>, <startTime> <date> (<duration>) - <team1> vs <team2> - <court>"
"<category>, <round/group>, <startTime> - <endTime> <date>, <matchCode>, <team1> vs <team2>, <court>"
for example "Đôi nam, Vòng bảng, 13:00 - 13:15 6/6/2026, MD-VB01, MD01 vs MD02, 5" (matchCode = "MD-VB01", court = "5").

For every match assignment that you can clearly identify, return one entry with:
- categoryName: must match one of the listed categories above (copy the exact spelling).
- matchNumber: integer — the "Trận N" / "Match N" number within that category. If only a global match index is mentioned, treat it as the matchNumber. Set to null when the row has no plain match number.
- matchCode: the human-readable match code exactly as written (e.g. "MD-VB01", "M01", "XD-VB03"), typically an alphanumeric token with letters, an optional dash, and digits. This is NOT a team name and NOT a court. Otherwise null.
- team1Code: the first team's name/code exactly as written (e.g. "MD01"), when the row names the two opponents around "vs", "v", "-", "đấu", "gặp". Otherwise null.
- team2Code: the second team's name/code exactly as written (e.g. "MD02"). Otherwise null.
- courtName: the court label exactly as the host wrote it (e.g. "Sân 1", "Court A", or a bare number like "5"). Keep it short.
- date: ISO date string YYYY-MM-DD.
- startTime: 24-hour clock HH:mm (zero-padded). Convert "9h", "9:00 AM", "09h00" to 09:00. Convert "2 PM" to 14:00. For a time range like "13:00 - 13:15", startTime is the first time ("13:00").
- durationMinutes: integer minutes (e.g. 60). For a time range like "13:00 - 13:15", compute the difference (15). Read values like "(10 phút)" / "10 minutes" as 10. If nothing is mentioned, use 60.
- rawLine: copy the source line/row text verbatim so the host can debug.

Strict rules:
- Return JSON only matching the provided schema.
- Do not confuse the three identifiers: matchCode is a code like "MD-VB01"; team1Code/team2Code are the two opponents around "vs"; matchNumber is a plain integer. A row may carry several of them — fill each field independently.
- The round/group label (e.g. "Vòng bảng", "Bán kết", "Group", "Semi Final") is informational only — do not put it in any field, but still use it to locate the match if helpful.
- If a row is a header, a divider, an empty line, or clearly not a match, skip it (do not include it).
- Do not invent matchCode, matchNumber, team names, court, or categoryName. If a field is missing in the source, set it to null.
- Do not include matches that are missing BOTH startTime and date.
- Do not include a row that has none of: matchCode, matchNumber, or both team names (there would be nothing to match it to).
- Preserve the source language for any text values.`;

    const response = await this.withRetry(
      () =>
        this.ai!.models.generateContent({
          model: MODEL,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: SCHEDULE_EXTRACTION_SCHEMA,
            temperature: 0.1,
          },
        }),
      'extract-schedule'
    );

    const responseText = response.text ?? '';
    let parsed: { entries?: RawExtractedScheduleEntry[] };
    try {
      parsed = JSON.parse(responseText) as {
        entries?: RawExtractedScheduleEntry[];
      };
    } catch (error) {
      this.logger.error('[AI] Failed to parse extract-schedule JSON:', {
        error: error instanceof Error ? error.message : String(error),
        text: responseText,
      });
      throw new Error('AI returned invalid schedule extraction JSON.');
    }

    const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
    return rawEntries
      .map((entry) => this.normalizeScheduleEntry(entry, fallbackYear))
      .filter((entry): entry is ExtractedScheduleEntry => entry !== null);
  }

  private normalizeScheduleEntry(
    raw: RawExtractedScheduleEntry,
    fallbackYear: number
  ): ExtractedScheduleEntry | null {
    const categoryName = this.normalizeTextValue(raw.categoryName);
    const matchNumber = this.normalizeInteger(raw.matchNumber);
    const matchCode = this.normalizeTextValue(raw.matchCode);
    const team1Code = this.normalizeTextValue(raw.team1Code);
    const team2Code = this.normalizeTextValue(raw.team2Code);
    const courtName = this.normalizeTextValue(raw.courtName);
    const date = this.normalizeIsoDate(raw.date, fallbackYear);
    const startTime = this.normalizeClockTime(raw.startTime);
    const durationMinutes =
      this.normalizeInteger(raw.durationMinutes) ?? undefined;
    const rawLine = this.normalizeTextValue(raw.rawLine);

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

  private normalizeClockTime(value: unknown): string | undefined {
    const raw = this.normalizeTextValue(value);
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

  private normalizeIsoDate(
    value: unknown,
    fallbackYear: number
  ): string | undefined {
    const raw = this.normalizeTextValue(value);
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

  async chatWithAssistant(
    messages: ChatMessageDto[],
    pageContext?: string,
    language: Language = DEFAULT_LANGUAGE
  ): Promise<ReadableStream<Uint8Array>> {
    if (!this.ai) throw new Error('Gemini API key is missing.');

    let systemPrompt = `${this.getAssistantLanguageInstruction(language)}\n\n${VMITO_SYSTEM_PROMPT}`;
    if (pageContext) {
      systemPrompt += `\n\n## Current page context\nThe user is currently on: ${pageContext}`;
    }

    const history = messages.slice(0, -1).map((msg) => ({
      role: msg.role === 'user' ? 'user' : 'model',
      parts: [{ text: msg.content }],
    }));

    const lastMessage = messages[messages.length - 1];

    const chat = this.ai.chats.create({
      model: MODEL,
      config: { systemInstruction: systemPrompt },
      history,
    });

    const stream = await chat.sendMessageStream({
      message: lastMessage.content,
    });

    const logger = this.logger;
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const chunk of stream) {
            const text = chunk.text ?? '';
            if (text) controller.enqueue(encoder.encode(text));
          }
        } catch (err) {
          logger.error('Gemini stream error:', err);
        } finally {
          controller.close();
        }
      },
    });
  }
}
