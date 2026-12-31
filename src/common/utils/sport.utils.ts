import { SportType } from '@prisma/client';
import { removeVietnameseTones } from './string.utils';

/**
 * Central sport registry. Every map is an exhaustive `Record<SportType, ...>`
 * so adding a value to the enum breaks the build at each place that needs an update.
 */

/** Normalized (tone-less, lowercase) keywords folded into searchTerms per sport. */
export const SPORT_SEARCH_TOKENS: Record<SportType, string> = {
  [SportType.BADMINTON]: 'cau long badminton',
  [SportType.PICKLEBALL]: 'pickleball',
  [SportType.TENNIS]: 'tennis quan vot',
};

/** Keywords used to detect the sport from free text (Facebook posts, AI output). */
export const SPORT_DETECTION_KEYWORDS: Record<SportType, string[]> = {
  [SportType.BADMINTON]: ['cau long', 'badminton', 'cầu lông'],
  [SportType.PICKLEBALL]: ['pickleball', 'pickle ball', 'pikleball', 'pickle'],
  [SportType.TENNIS]: ['tennis', 'tenis', 'quan vot', 'quần vợt'],
};

// In the Facebook groups we crawl, "social" is the established shorthand for
// a pickleball social-play session.
const SOCIAL_PATTERN = /(?:^|[^\p{L}\p{N}_])social(?:$|[^\p{L}\p{N}_])/iu;

const mentionsSport = (text: string, sport: SportType): boolean => {
  const haystack = removeVietnameseTones(text).toLowerCase();
  return SPORT_DETECTION_KEYWORDS[sport].some((keyword) =>
    haystack.includes(removeVietnameseTones(keyword).toLowerCase())
  );
};

/**
 * Whether a crawled post is a pickleball "social". A post that names tennis
 * and not pickleball is a tennis social instead.
 */
export const isPickleballSocialPost = (text: string): boolean =>
  SOCIAL_PATTERN.test(text) &&
  (mentionsSport(text, SportType.PICKLEBALL) ||
    !mentionsSport(text, SportType.TENNIS));

export const DEFAULT_SPORT_TYPE: SportType = SportType.BADMINTON;

export const isSportType = (value: unknown): value is SportType =>
  typeof value === 'string' &&
  (Object.values(SportType) as string[]).includes(value);

export const normalizeSportType = (
  value: unknown,
  fallback: SportType = DEFAULT_SPORT_TYPE
): SportType => (isSportType(value) ? value : fallback);

/** Supported sports of a venue, tolerating rows created before `sportTypes` existed. */
export const resolveVenueSportTypes = (venue: {
  sportType?: SportType | null;
  sportTypes?: SportType[] | null;
}): SportType[] => {
  const supported = (venue.sportTypes ?? []).filter(isSportType);
  return supported.length > 0
    ? supported
    : [normalizeSportType(venue.sportType)];
};

export const venueSupportsSport = (
  venue: { sportType?: SportType | null; sportTypes?: SportType[] | null },
  sport: SportType
): boolean => resolveVenueSportTypes(venue).includes(sport);
