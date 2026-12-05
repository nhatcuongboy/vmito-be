import { SportType } from '@prisma/client';

// No placeId and no venueId: identifiers are never accepted from model output.
// A Google placeId or a Vmito venue id invented by the model looks perfectly
// well-formed but points at the wrong record (or none), so the only trusted
// source for both is the server-side venue match.
export type RawExtractedVenue = {
  name?: string | null;
  address?: string | null;
  district?: string | null;
  city?: string | null;
  // No newAddress: it is always derived server-side, never AI-guessed.
  newDistrict?: string | null;
  newCity?: string | null;
};

export type RawExtractedCourt = {
  courtNumber?: number | string | null;
  courtName?: string | null;
  direction?: 'HORIZONTAL' | 'VERTICAL' | null;
};

export type RawExtractedSession = {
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

export type VenueMatch = {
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

export type VenueMatchResult = {
  venue: VenueMatch;
  score: number;
};

export type RawExtractedScheduleEntry = {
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
