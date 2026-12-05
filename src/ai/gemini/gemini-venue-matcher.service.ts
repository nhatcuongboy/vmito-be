import { Injectable, Logger } from '@nestjs/common';
import { ExtractedVenue } from '../dto/extract-session.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { SportType } from '@prisma/client';
import { removeVietnameseTones } from '../../common/utils/string.utils';
import { VENUE_MATCH_THRESHOLD } from './gemini.constants';
import { VenueMatch, VenueMatchResult } from './gemini.types';

/** Matches an AI-extracted venue against the Vmito venue directory. */
@Injectable()
export class GeminiVenueMatcherService {
  private readonly logger = new Logger('GeminiService');

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Find best matching venue in database based on AI extracted venue data.
   * When the post's sport is known, only venues offering it are considered.
   */
  async findMatchingVenue(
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
}
