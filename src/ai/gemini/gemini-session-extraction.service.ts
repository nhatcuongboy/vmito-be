import { Injectable, Logger } from '@nestjs/common';
import { ExtractedSessionDto } from '../dto/extract-session.dto';
import {
  Language,
  DEFAULT_LANGUAGE,
} from '../../common/constants/language.enum';
import { SportType } from '@prisma/client';
import {
  DEFAULT_SPORT_TYPE,
  isPickleballSocialPost,
  normalizeSportType,
} from '../../common/utils/sport.utils';
import { MODEL, getDatePartsInVietnam } from './gemini.constants';
import { SESSION_EXTRACTION_SCHEMA } from './gemini.schemas';
import { RawExtractedSession } from './gemini.types';
import { getLanguageInstruction } from './gemini-language.util';
import {
  buildLocationFallback,
  canonicalVenue,
  normalizeExtractedSession,
} from './session-normalize.util';
import { GeminiClientService } from './gemini-client.service';
import { GeminiVenueMatcherService } from './gemini-venue-matcher.service';

/** Extracts a session draft from a free-text post (Facebook crawler, AI create). */
@Injectable()
export class GeminiSessionExtractionService {
  private readonly logger = new Logger('GeminiService');

  constructor(
    private readonly client: GeminiClientService,
    private readonly venueMatcher: GeminiVenueMatcherService
  ) {}

  async extractSessionFromArticle(
    articleContent: string,
    language: Language = DEFAULT_LANGUAGE
  ): Promise<ExtractedSessionDto> {
    if (!this.client.ai) throw new Error('Gemini API key is missing.');

    const currentDate = getDatePartsInVietnam();
    const languageInstruction = getLanguageInstruction(language);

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
- sportType: BADMINTON when the post is about badminton ("cầu lông", "badminton", shuttlecock/cầu brands, levels like TBY/TB+), PICKLEBALL when it is about pickleball ("pickleball", "pickle", "bóng nhựa", paddle/vợt pickleball, or "social" — used in the crawled groups as shorthand for a pickleball social-play session), TENNIS when it is about tennis ("tennis", "quần vợt", "banh nỉ", NTRP ratings such as 3.0/3.5). A venue merely called "sân tennis" does not make a badminton or pickleball post a tennis post. Use null if the sport is not stated and cannot be inferred confidently — do not guess.
- description: Public details from the post that help players understand the session.
- notes: Operational/private notes, special rules, reminders, or fee caveats from the post.
- location: This is the Session.location / "Địa điểm" field shown in the session form. Extract the display location exactly as well as possible. Prefer venue name plus address/area if present, for example "Sân ABC, Quận 7" or "Sân ABC, 123 Nguyễn Văn Linh, Quận 7". Do not put unrelated notes here.
- venue: Structured venue data for matching against the database. venue.name is the court/venue name only; venue.address is the full address if available; district/city are administrative areas.
- startTime/endTime: ISO 8601 datetime strings. If only time is given (e.g. "18h-20h") and no calendar date is mentioned, combine it with current date ${currentDate.date}. If date is mentioned without year, use year ${currentDate.year}. Use Vietnam time.
- sessionDuration: Duration in minutes if explicitly stated or computable from startTime/endTime.
- requiredLevels: Array of level short labels. Use only: Y-, Y, Y+, TBY, TB-, TB, TB+, K, BC, CN. For ranges, include every level in the range, e.g. "Yếu- đến TBY" -> ["Y-","Y","Y+","TBY"] and "TB- đến Khá" -> ["TB-","TB","TB+","K"]. Return null if all levels are welcome or no level is mentioned, and for tennis ratings (NTRP or point totals), which do not map onto these labels.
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

    const response = await this.client.withRetry(
      () =>
        this.client.ai!.models.generateContent({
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

    const extracted = normalizeExtractedSession(rawExtracted);

    // "Social" posts from the configured Facebook groups are pickleball
    // recruitment posts. Apply this before venue matching so only pickleball
    // venues are considered, even if the model returned null or BADMINTON.
    if (isPickleballSocialPost(articleContent)) {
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
      const match = await this.venueMatcher.findMatchingVenue(
        venueForMatching,
        extracted.sportType
      );
      if (match) {
        extracted.venueId = match.venue.id;
        extracted.venue = canonicalVenue(match.venue);
        extracted.location = buildLocationFallback(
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
}
