import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { Prisma, SportType } from '@prisma/client';
import { VALID_LEVELS } from '../../common/constants/level.constants';
import {
  DEFAULT_SPORT_TYPE,
  SPORT_SEARCH_TOKENS,
  normalizeSportType,
  resolveVenueSportTypes,
} from '../../common/utils/sport.utils';
import { resolveCrawledSessionLocation } from '../utils/crawled-location.util';
import {
  generateSlug,
  removeVietnameseTones,
} from '../../common/utils/string.utils';
import { SportAvailabilityService } from '../../feature-flags/sport-availability.service';
import { ExtractedSessionDto } from '../../ai/dto/extract-session.dto';

/** Creates sessions from crawled Facebook posts (webhooks / AI extraction). */
@Injectable()
export class CrawledSessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly sportAvailability: SportAvailabilityService
  ) {}

  /**
   * Create a view-only "kèo vãng lai" session imported from a public Facebook
   * post (via Apify webhook + Gemini extraction).
   *
   * Unlike {@link create}, this deliberately freezes all interaction logic:
   * it does NOT create Court / Player records and does NOT send notifications.
   * The session is hosted by the system bot user (CRAWLER_BOT_USER_ID) and
   * flagged with isCrawled=true so the frontend renders a read-only variant.
   *
   * Deduplication is enforced by unique permalink and crawl-fingerprint
   * columns: re-ingesting the same post, or the same author's copy of it in
   * another group, is a no-op that returns null (nothing created). Posts about
   * a sport that is still switched off are skipped the same way.
   */
  async createCrawledSession(
    extracted: ExtractedSessionDto,
    externalUrl: string,
    externalSource?: string,
    meta?: {
      authorName?: string;
      authorUrl?: string;
      authorAvatar?: string;
      groupUrl?: string;
      coverPhoto?: string;
      crawlFingerprint?: string;
    }
  ) {
    // Fast path for repeat webhooks. The unique constraints below are still
    // essential because separate webhook workers can pass this check together.
    const existing = await this.prisma.session.findFirst({
      where: {
        OR: [
          { externalUrl },
          ...(meta?.crawlFingerprint
            ? [{ crawlFingerprint: meta.crawlFingerprint }]
            : []),
        ],
      },
      select: { id: true },
    });
    if (existing) {
      return null;
    }

    const botUserId = this.configService.get<string>('crawler.botUserId');
    if (!botUserId) {
      throw new BadRequestException(
        'CRAWLER_BOT_USER_ID is not configured; cannot import crawled sessions.'
      );
    }
    const botUser = await this.prisma.user.findUnique({
      where: { id: botUserId },
    });
    if (!botUser) {
      throw new NotFoundException(
        `Crawler bot user "${botUserId}" not found; seed it before importing.`
      );
    }

    // Re-verify the venue the AI matched: the id may have been soft-deleted or
    // merged between extraction and ingest, and linking a stale id would blow
    // up on the foreign key instead of degrading to a custom location.
    const matchedVenueId = extracted.venueId?.trim();
    let verifiedVenue: {
      id: string;
      name: string;
      sportType: SportType;
    } | null = null;
    if (matchedVenueId) {
      const dbVenue = await this.prisma.venue.findUnique({
        where: { id: matchedVenueId },
        select: { id: true, name: true, sportType: true, sportTypes: true },
      });
      if (dbVenue?.name?.trim()) {
        verifiedVenue = {
          id: dbVenue.id,
          name: dbVenue.name.trim(),
          // Prefer the sport the post is about when the venue offers it.
          sportType: resolveVenueSportTypes(dbVenue).includes(
            normalizeSportType(extracted.sportType)
          )
            ? normalizeSportType(extracted.sportType)
            : dbVenue.sportType,
        };
      }
    }

    const sportType = extracted.sportType
      ? normalizeSportType(extracted.sportType)
      : (verifiedVenue?.sportType ?? DEFAULT_SPORT_TYPE);
    if (!(await this.sportAvailability.isAvailable(sportType))) return null;

    const resolvedLocation = resolveCrawledSessionLocation(
      extracted,
      verifiedVenue
    );

    // Resolve the venue name for the session title:
    // 1. The canonical DB name when the venue was verified.
    // 2. Otherwise the AI-extracted venue name from the post text.
    // 3. Fall back to the extracted free-form name or the generic placeholder.
    const resolvedVenueName =
      verifiedVenue?.name || extracted.venue?.name?.trim() || undefined;

    // Session name follows the "Kèo sân {tên sân}" convention so that cards in
    // the discovery feed immediately convey both the session and its venue.
    // Fall back to the AI's title or the generic placeholder when no venue
    // could be determined.
    const name = resolvedVenueName
      ? `Kèo sân ${resolvedVenueName}`
      : extracted.name?.trim() || 'Kèo vãng lai';
    const sessionDuration = extracted.sessionDuration ?? 120;

    // Only keep valid level IDs; ignore anything else
    const requiredLevels = (extracted.requiredLevels || []).filter((level) =>
      VALID_LEVELS.includes(level)
    );

    const finalLocation = resolvedLocation.location;

    const scheduledStart = extracted.startTime
      ? new Date(extracted.startTime)
      : new Date();
    const scheduledEnd = extracted.endTime
      ? new Date(extracted.endTime)
      : new Date(scheduledStart.getTime() + sessionDuration * 60 * 1000);
    const gracePeriodEnd = new Date(scheduledEnd.getTime() + 30 * 60 * 1000);

    const sessionSlug = `${generateSlug(name)}-${Math.random().toString(36).substring(2, 7)}`;
    const sessionSearchTerms = removeVietnameseTones(
      [
        name,
        finalLocation,
        extracted.hostName,
        ...resolvedLocation.searchTerms,
        SPORT_SEARCH_TOKENS[sportType],
      ]
        .filter(Boolean)
        .join(' ')
    ).toLowerCase();

    try {
      return await this.prisma.session.create({
        data: {
          name,
          slug: sessionSlug,
          hostId: botUserId,
          sportType,
          venueId: resolvedLocation.venueId,
          isCrawled: true,
          externalUrl,
          crawlFingerprint: meta?.crawlFingerprint,
          externalSource,
          externalAuthorUrl: meta?.authorUrl,
          externalAuthorAvatar: meta?.authorAvatar,
          externalGroupUrl: meta?.groupUrl,
          coverPhoto: meta?.coverPhoto,
          // View-only: no player management, keep guest/new-player flags off
          allowGuestJoin: false,
          allowNewPlayers: false,
          numberOfCourts: extracted.numberOfCourts ?? 1,
          sessionDuration,
          maxPlayersPerCourt: extracted.maxPlayersPerCourt ?? 8,
          requiredLevels,
          searchTerms: sessionSearchTerms,
          scheduledStartTime: scheduledStart,
          scheduledEndTime: scheduledEnd,
          gracePeriodEnd,
          startTime: scheduledStart,
          endTime: scheduledEnd,
          status: 'PREPARING',
          description: extracted.description,
          notes: extracted.notes ?? null,
          location: finalLocation,
          customLocationName: resolvedLocation.customLocationName,
          customLocationAddress: resolvedLocation.customLocationAddress,
          customLocationPlaceId: resolvedLocation.customLocationPlaceId,
          customLocationLat: resolvedLocation.customLocationLat,
          customLocationLng: resolvedLocation.customLocationLng,
          customLocationDistrict: resolvedLocation.customLocationDistrict,
          customLocationCity: resolvedLocation.customLocationCity,
          hostName: meta?.authorName || extracted.hostName,
          hostPhone: extracted.hostPhone,
          defaultMatchType: extracted.defaultMatchType || 'DOUBLES',
          shuttlecock: extracted.shuttlecock,
          // Fee (display only) — created inline via nested write
          ...(extracted.feeConfig
            ? {
                feeConfig: {
                  create: {
                    feeType: extracted.feeConfig.feeType,
                    maleFee: extracted.feeConfig.maleFee ?? null,
                    femaleFee: extracted.feeConfig.femaleFee ?? null,
                    notes: extracted.feeConfig.notes ?? null,
                  },
                },
              }
            : {}),
        },
        include: {
          host: {
            select: { id: true, name: true, email: true, image: true },
          },
          venue: true,
          feeConfig: true,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return null;
      }
      throw error;
    }
  }
}
