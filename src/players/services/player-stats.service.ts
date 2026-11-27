import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { calculatePlayerPointDifferentials } from '../player-statistics.utils';

/** Player statistics and a host's recent players. */
@Injectable()
export class PlayerStatsService {
  constructor(private readonly prisma: PrismaService) {}

  async getPlayerStatistics(
    sessionId: string,
    options?: {
      sortBy?: string;
      sortOrder?: 'asc' | 'desc';
      gender?: string;
      level?: string;
      status?: string;
    }
  ) {
    const {
      sortBy = 'playerNumber',
      sortOrder = 'asc',
      gender,
      level,
      status,
    } = options || {};

    // Validate session exists
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // Build player filters
    const playerFilters: Record<string, unknown> = {
      sessionId,
      registrationStatus: 'APPROVED',
    };
    if (gender) (playerFilters as { gender?: string }).gender = gender;
    if (level) (playerFilters as { level?: string }).level = level;
    if (status) (playerFilters as { status?: string }).status = status;

    // Get all players in the session
    const players = await this.prisma.player.findMany({
      where: playerFilters,
    });

    // Get all matches in the session
    const matches = await this.prisma.match.findMany({
      where: { sessionId },
      include: {
        players: true,
        court: {
          select: {
            direction: true,
          },
        },
      },
    });

    const pointDifferentials = calculatePlayerPointDifferentials(matches);

    // Build statistics for each player
    const playerStats = players.map((player) => {
      // Matches played by this player
      const playedMatches = matches.filter((match) =>
        match.players.some((mp) => mp.playerId === player.id)
      );
      const totalMatches = playedMatches.length;

      // Count regular and extra matches
      const regularMatches = playedMatches.filter(
        (match) => !match.isExtra
      ).length;
      const extraMatches = playedMatches.filter(
        (match) => match.isExtra
      ).length;

      // Wins: player is in winning pair
      const wins = playedMatches.filter((match) => {
        if (!match.winnerIds) return false;
        try {
          const winnerIds =
            typeof match.winnerIds === 'string'
              ? (JSON.parse(match.winnerIds) as string[])
              : Array.isArray(match.winnerIds)
                ? (match.winnerIds as string[])
                : [];
          return Array.isArray(winnerIds) && winnerIds.includes(player.id);
        } catch {
          return false;
        }
      }).length;

      // Losses: Match is decisive (has winners, not draw) AND player is not a winner
      const losses = playedMatches.filter((match) => {
        // If it's a draw, it's not a loss
        if (match.isDraw) return false;

        let winnerIds: string[] = [];
        if (match.winnerIds) {
          try {
            winnerIds =
              typeof match.winnerIds === 'string'
                ? (JSON.parse(match.winnerIds) as string[])
                : Array.isArray(match.winnerIds)
                  ? (match.winnerIds as string[])
                  : [];
          } catch {
            // If parsing fails, assume no valid winners
            return false;
          }
        }

        // If no winners recorded, it's a "no result" match, not a loss
        if (!winnerIds || winnerIds.length === 0) return false;

        // It is a loss if there ARE winners but player is not one of them
        return !winnerIds.includes(player.id);
      }).length;

      // Note: winRate is calculated based on decisive matches or total matches?
      // Usually Win Rate = Wins / Total Matches * 100.
      // If we keep "Total Matches" as denominator, Win Rate will define "winning percentage out of all games played".
      // If we want "winning percentage excluding draws/no-results", denominator should be (wins + losses).
      // Given the current simple UI, keeping Total Matches as denominator is safer/standard,
      // but users might wonder why Wins + Losses != Total Matches.
      // However, correcting "Losses" is the priority.

      const winRate =
        totalMatches > 0 ? Math.round((wins / totalMatches) * 100) : 0;

      // Calculate total play time
      const totalPlayTime = playedMatches.reduce((total, match) => {
        if (match.startTime && match.endTime) {
          const duration = Math.round(
            (match.endTime.getTime() - match.startTime.getTime()) / (1000 * 60)
          );
          return total + duration;
        }
        return total;
      }, 0);

      // Calculate total shuttlecocks
      const matchesWithShuttlecock = playedMatches.filter(
        (match) => match.shuttlecockCount != null
      );
      const totalShuttlecocks =
        matchesWithShuttlecock.length > 0
          ? matchesWithShuttlecock.reduce(
              (total, match) => total + (match.shuttlecockCount || 0),
              0
            )
          : null;

      const pointDifferential = pointDifferentials.get(player.id);

      return {
        playerId: player.id,
        playerNumber: player.playerNumber,
        name: player.name,
        gender: player.gender,
        level: player.level,
        totalMatches,
        regularMatches,
        extraMatches,
        wins,
        losses,
        winRate,
        averageScore: 0, // Simplified - would need score parsing
        scoredMatches: pointDifferential?.scoredMatches ?? 0,
        averagePointDifferential:
          pointDifferential?.averagePointDifferential ?? null,
        totalPlayTime,
        totalWaitTime: player.totalWaitTime,
        totalShuttlecocks,
        status: player.status,
      };
    });

    // Sort the player statistics
    const sortedPlayerStats = playerStats.sort((a, b) => {
      const aValue = a[sortBy as keyof typeof a];
      const bValue = b[sortBy as keyof typeof b];

      // Handle string comparisons (case-insensitive)
      if (typeof aValue === 'string' && typeof bValue === 'string') {
        if (aValue.toLowerCase() < bValue.toLowerCase()) {
          return sortOrder === 'asc' ? -1 : 1;
        }
        if (aValue.toLowerCase() > bValue.toLowerCase()) {
          return sortOrder === 'asc' ? 1 : -1;
        }
        return 0;
      }

      // Handle null/undefined values
      if (aValue == null && bValue == null) return 0;
      if (aValue == null) return sortOrder === 'asc' ? 1 : -1;
      if (bValue == null) return sortOrder === 'asc' ? -1 : 1;

      // Compare values
      if (aValue < bValue) return sortOrder === 'asc' ? -1 : 1;
      if (aValue > bValue) return sortOrder === 'asc' ? 1 : -1;
      return 0;
    });

    return {
      sessionId,
      playerStats: sortedPlayerStats,
      filters: {
        gender,
        level,
        status,
        sortBy,
        sortOrder,
      },
      lastUpdated: new Date().toISOString(),
    };
  }

  /**
   * Get host's recent players & roster profiles to quickly select when creating a new session
   */
  async getHostRecentPlayers(hostId: string, clubId?: string, search?: string) {
    if (!hostId) {
      throw new BadRequestException('Host ID is required');
    }

    const profileWhere: Prisma.HostPlayerProfileWhereInput = {
      status: 'ACTIVE',
    };

    if (clubId) {
      if (clubId === 'none') {
        profileWhere.hostId = hostId;
        profileWhere.clubId = null;
      } else {
        profileWhere.clubId = clubId;
      }
    } else {
      profileWhere.hostId = hostId;
    }

    if (search) {
      const q = search.trim();
      profileWhere.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
      ];
    }

    const profiles = await this.prisma.hostPlayerProfile.findMany({
      where: profileWhere,
      include: {
        club: {
          select: {
            id: true,
            name: true,
            color: true,
            logo: true,
          },
        },
        _count: {
          select: { players: true },
        },
        players: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true },
        },
      },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });

    return profiles.map((p) => ({
      profileId: p.id,
      name: p.name,
      gender: p.gender,
      level: p.level,
      phone: p.phone,
      clubId: p.clubId,
      club: p.club,
      totalSessions: p._count.players,
      lastPlayedAt: p.players[0]?.createdAt || null,
      isRosterProfile: true,
      userId: p.linkedUserId,
    }));
  }

  /**
   * System users the host most recently added to (or approved into) their own
   * sessions, newest first. Read from `players` rather than the roster:
   * adding a system user creates a Player with `userId` but no roster profile
   * unless the host opts into `saveToRoster`, so `getHostRecentPlayers` misses
   * most of them.
   */
  async getHostRecentUsers(hostId: string, limit?: number) {
    if (!hostId) {
      throw new BadRequestException('Host ID is required');
    }

    const requested =
      limit !== undefined && Number.isFinite(limit) ? limit : 30;
    const take = Math.min(50, Math.max(1, requested));

    // Raw SQL on purpose: Prisma's groupBy joins `sessions` to apply the host
    // filter and then emits an unqualified MAX("createdAt"), which Postgres
    // rejects as ambiguous (42702) because both tables have that column.
    // COUNT is cast to int because bigint cannot be JSON-serialised.
    const grouped = await this.prisma.$queryRaw<
      { userId: string; lastAddedAt: Date; totalSessions: number }[]
    >`
      SELECT p."userId" AS "userId",
             MAX(p."createdAt") AS "lastAddedAt",
             COUNT(*)::int AS "totalSessions"
      FROM "players" p
      JOIN "sessions" s ON s."id" = p."sessionId"
      WHERE s."hostId" = ${hostId}
        AND p."userId" IS NOT NULL
        AND p."registrationStatus" = 'APPROVED'
      GROUP BY p."userId"
      ORDER BY MAX(p."createdAt") DESC
      LIMIT ${take}
    `;

    const userIds = grouped.map((row) => row.userId);
    if (userIds.length === 0) {
      return [];
    }

    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: {
        id: true,
        name: true,
        email: true,
        image: true,
        gender: true,
        level: true,
        levelDescription: true,
      },
    });
    const usersById = new Map(users.map((u) => [u.id, u]));

    // Re-apply the SQL ordering; findMany does not preserve `in` order.
    return grouped.flatMap((row) => {
      const user = usersById.get(row.userId);
      if (!user) return [];
      return [
        {
          ...user,
          lastAddedAt: row.lastAddedAt,
          totalSessions: row.totalSessions,
        },
      ];
    });
  }
}
