import { VN_TIME_ZONE } from '../../common/utils/vn-time.utils';

export const MODEL = 'gemini-3.5-flash-lite';

export const DEFAULT_MAX_PLAYERS_PER_COURT = 8;

export const VENUE_MATCH_THRESHOLD = 60;

export const GEMINI_MAX_RETRIES = 3;

export const GEMINI_INITIAL_DELAY_MS = 1000;

// In the Facebook groups we crawl, "social" is the established shorthand for
// a pickleball social-play session. Keep this as a deterministic post-process
// so the crawler does not depend on the model recognizing that local usage.
export const PICKLEBALL_SOCIAL_PATTERN =
  /(?:^|[^\p{L}\p{N}_])social(?:$|[^\p{L}\p{N}_])/iu;

/**
 * Maps AI-returned short name strings to stable numeric level IDs.
 */
export const LEVEL_SHORT_NAME_MAP: Record<string, number> = {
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

export const getDatePartsInVietnam = () => {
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
