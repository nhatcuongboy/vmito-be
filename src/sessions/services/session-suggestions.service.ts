import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { getLevelDistance } from '../../common/constants/level.constants';
import {
  SPORT_LEVELS_SELECT,
  levelForSport,
} from '../../common/utils/sport-level.utils';
import { distanceKm } from '../../common/utils/geo.utils';
import { toVietnamDayHour } from '../../common/utils/vn-time.utils';

/** Per-user session suggestions based on level, location and play history. */
@Injectable()
export class SessionSuggestionsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Get suggested sessions for a user based on level, location, and play history
   */
  async getSuggestions(
    userId: string,
    query: {
      lat?: number;
      lng?: number;
      radius?: number;
      page?: number;
      limit?: number;
      favoriteHostOnly?: boolean;
    }
  ) {
    const radius = query.radius || 15;
    const page = query.page || 1;
    const limit = query.limit || 12;
    const skip = (page - 1) * limit;
    const lat = query.lat;
    const lng = query.lng;
    const hasLocation = lat !== undefined && lng !== undefined;

    // 1. Get user profile
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        level: true,
        sportLevels: SPORT_LEVELS_SELECT,
        gender: true,
      },
    });
    if (!user) throw new NotFoundException('User not found');

    // 2. Get user's play history (last 50 sessions)
    const recentPlayers = await this.prisma.player.findMany({
      where: {
        userId,
        registrationStatus: 'APPROVED',
        session: { status: { in: ['FINISHED', 'IN_PROGRESS'] } },
      },
      include: {
        session: {
          select: { venueId: true, hostId: true, startTime: true },
        },
      },
      orderBy: { joinedAt: 'desc' },
      take: 50,
    });

    // Extract patterns from history
    const venueFrequency: Record<string, number> = {};
    const hostFrequency: Record<string, number> = {};
    const dayFrequency: Record<number, number> = {};
    const hourFrequency: Record<number, number> = {};

    for (const p of recentPlayers) {
      if (p.session.venueId) {
        venueFrequency[p.session.venueId] =
          (venueFrequency[p.session.venueId] || 0) + 1;
      }
      if (p.session.hostId) {
        hostFrequency[p.session.hostId] =
          (hostFrequency[p.session.hostId] || 0) + 1;
      }
      if (p.session.startTime) {
        const { day, hour } = toVietnamDayHour(p.session.startTime);
        dayFrequency[day] = (dayFrequency[day] || 0) + 1;
        hourFrequency[hour] = (hourFrequency[hour] || 0) + 1;
      }
    }

    const topVenueIds = Object.entries(venueFrequency)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([id]) => id);

    const topHostIds = Object.entries(hostFrequency)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id]) => id);

    const maxDayFreq = Math.max(...Object.values(dayFrequency), 1);
    const maxHourFreq = Math.max(...Object.values(hourFrequency), 1);
    const maxHostFreq = Math.max(...Object.values(hostFrequency), 1);
    const hasHistory = recentPlayers.length > 0;

    // 3. Get candidate sessions
    const now = new Date();
    const where: Prisma.SessionWhereInput = {
      status: 'PREPARING',
      endTime: { gt: now },
      allowNewPlayers: true,
      registrationOpen: true,
      isInternal: false,
      NOT: {
        players: {
          some: {
            userId,
            registrationStatus: { in: ['PENDING', 'APPROVED'] },
          },
        },
      },
    };

    if (query.favoriteHostOnly) {
      if (topHostIds.length === 0) {
        return {
          data: [],
          pagination: { page, limit, total: 0, totalPages: 0 },
          meta: {
            isPersonalized: hasHistory,
            favoriteHostOnly: true,
            favoriteHostIds: [],
            reason: 'NO_FAVORITE_HOST_HISTORY',
          },
        };
      }
      where.hostId = { in: topHostIds };
    }

    const candidates = await this.prisma.session.findMany({
      where: {
        ...where,
      },
      include: {
        host: {
          select: { id: true, name: true, email: true, image: true },
        },
        venue: true,
        feeConfig: true,
        _count: {
          select: {
            players: { where: { registrationStatus: 'APPROVED' } },
            courts: true,
          },
        },
        courts: {
          orderBy: { courtNumber: 'asc' },
        },
      },
      orderBy: [{ startTime: 'asc' }, { createdAt: 'desc' }],
      take: 200,
    });

    // 4. Score each session
    const scored = candidates.flatMap((session) => {
      const matchReasons: string[] = [];
      let totalScore = 0;

      const maxPlayers = session.numberOfCourts * session.maxPlayersPerCourt;
      const approvedPlayers = session._count?.players || 0;
      const availableSlots = maxPlayers - approvedPlayers;
      if (availableSlots <= 0) return [];

      // Level match (weight: 0.25)
      const userLevel = levelForSport(user, session.sportType);
      let levelScore = 0.5;
      if (!session.requiredLevels || session.requiredLevels.length === 0) {
        levelScore = 1.0;
        matchReasons.push('level_match');
      } else if (userLevel && session.requiredLevels.includes(userLevel)) {
        levelScore = 1.0;
        matchReasons.push('level_match');
      } else if (
        userLevel &&
        session.requiredLevels.some(
          (level) => getLevelDistance(level, userLevel) <= 1
        )
      ) {
        levelScore = 0.5;
      } else {
        levelScore = 0.0;
      }
      totalScore += 0.25 * levelScore;

      // Distance (weight: 0.20)
      let distance: number | null = null;
      let distanceScore = hasLocation ? 0 : 0.5;
      if (hasLocation && session.venue?.lat && session.venue?.lng) {
        distance = distanceKm(lat, lng, session.venue.lat, session.venue.lng);
        if (distance > radius) return [];
        distanceScore = Math.max(0, 1 - distance / radius);
        if (distanceScore > 0.5) {
          matchReasons.push('nearby');
        }
      }
      totalScore += 0.2 * distanceScore;

      // Schedule match (weight: 0.15)
      let scheduleScore = hasHistory ? 0 : 0.5;
      if (hasHistory && session.startTime) {
        const { day: sessionDay, hour: sessionHour } = toVietnamDayHour(
          session.startTime
        );
        const dayScore = (dayFrequency[sessionDay] || 0) / maxDayFreq;
        const hourScore = (hourFrequency[sessionHour] || 0) / maxHourFreq;
        scheduleScore = dayScore * 0.5 + hourScore * 0.5;
        if (scheduleScore > 0.5) {
          matchReasons.push('preferred_time');
        }
      }
      totalScore += 0.15 * scheduleScore;

      // Venue familiarity (weight: 0.15)
      let venueScore = hasHistory ? 0.3 : 0.5;
      if (session.venueId && topVenueIds.includes(session.venueId)) {
        venueScore = 1.0;
        matchReasons.push('familiar_venue');
      }
      totalScore += 0.15 * venueScore;

      // Host familiarity (weight: 0.15)
      const hostVisitCount = hostFrequency[session.hostId] || 0;
      const hostScore = hasHistory ? hostVisitCount / maxHostFreq : 0.5;
      if (hostVisitCount > 0) {
        matchReasons.push('favorite_host');
      }
      totalScore += 0.15 * hostScore;

      // Available slots (weight: 0.10)
      const slotsScore = Math.min(1, availableSlots / 4);
      if (availableSlots > 0) {
        matchReasons.push('available_slots');
      }
      totalScore += 0.1 * slotsScore;

      return {
        ...session,
        score: Math.round(totalScore * 100) / 100,
        scoreComponents: {
          level: Math.round(levelScore * 100) / 100,
          distance: Math.round(distanceScore * 100) / 100,
          schedule: Math.round(scheduleScore * 100) / 100,
          venue: Math.round(venueScore * 100) / 100,
          host: Math.round(hostScore * 100) / 100,
          slots: Math.round(slotsScore * 100) / 100,
        },
        availableSlots,
        maxPlayers,
        hostAffinity: hostVisitCount,
        isFavoriteHost: hostVisitCount > 0,
        distance,
        matchReasons,
      };
    });

    // 5. Sort by score descending, paginate
    scored.sort((a, b) => b.score - a.score);
    const total = scored.length;
    const paginated = scored.slice(skip, skip + limit);

    return {
      data: paginated,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      meta: {
        isPersonalized: hasHistory,
        favoriteHostOnly: !!query.favoriteHostOnly,
        favoriteHostIds: topHostIds,
      },
    };
  }
}
