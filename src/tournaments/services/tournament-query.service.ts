import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ScoreboardQueryDto } from '../dto/scoreboard-query.dto';
import { VENUE_PUBLIC_OMIT } from '../../venues/venues.service';
import { UMPIRE_PUBLIC_OMIT } from '../public-contacts';
import { PUBLIC_HOST_SELECT, withPublicHost } from '../public-host';
import { MatchStatus } from '@prisma/client';
import { PUBLIC_MATCH_SCORING_INCLUDE } from '../../categories/scoring/match-include';
import { normalizeMatchForBroadcast } from '../../categories/scoring/normalize-match';

/** Read models for one tournament: detail, matches, progress, scoreboard, courts. */
@Injectable()
export class TournamentQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async findOne(idOrSlug: string) {
    // Try by id first, then by slug
    const tournament = await this.prisma.tournament.findFirst({
      where: {
        OR: [{ id: idOrSlug }, { slug: idOrSlug }],
      },
      include: {
        host: { select: PUBLIC_HOST_SELECT },
        venue: { omit: VENUE_PUBLIC_OMIT },
        tournamentVenues: {
          include: {
            venue: { omit: VENUE_PUBLIC_OMIT },
            courts: { orderBy: { courtNumber: 'asc' } },
          },
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        },
        categories: {
          include: {
            _count: {
              select: {
                registrations: true,
                matches: true,
                groups: true,
              },
            },
          },
          orderBy: {
            createdAt: 'asc',
          },
        },
        umpires: {
          omit: UMPIRE_PUBLIC_OMIT,
          orderBy: {
            createdAt: 'asc',
          },
        },
        scoringDevices: {
          orderBy: {
            createdAt: 'asc',
          },
        },
        courts: {
          orderBy: {
            courtNumber: 'asc',
          },
        },
        _count: {
          select: {
            players: true,
            pairs: true,
            categories: true,
          },
        },
      },
    });

    if (!tournament) {
      throw new NotFoundException('Tournament not found');
    }

    // Matches with a time or court assigned — lets the dashboard mark the
    // schedule setup step as done without fetching the full schedule.
    const scheduledMatchesCount = await this.prisma.categoryMatch.count({
      where: {
        category: { tournamentId: tournament.id },
        OR: [{ startTime: { not: null } }, { courtId: { not: null } }],
      },
    });

    return { ...withPublicHost(tournament), scheduledMatchesCount };
  }

  // --- All Matches across categories ---
  async getAllMatches(tournamentId: string) {
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');

    const playerSelect = {
      id: true,
      tournamentId: true,
      name: true,
      code: true,
      gender: true,
      image: true,
    } as const;

    return this.prisma.categoryMatch.findMany({
      where: {
        category: { tournamentId },
      },
      omit: {
        // pointLog is large (100+ entries per match) and not used by public views
        pointLog: true,
        // Live-scoring internals not needed for read-only consumers
        scoreVersion: true,
        // Schedule management internals not consumed by the public API
        queueOrder: true,
        isQueued: true,
        scheduledDuration: true,
        autoAssignedAt: true,
        assignedBy: true,
      },
      include: {
        participants: {
          include: {
            categoryRegistration: {
              include: {
                player: { select: playerSelect },
                pair: {
                  select: {
                    id: true,
                    tournamentId: true,
                    name: true,
                    type: true,
                    notes: true,
                    createdAt: true,
                    updatedAt: true,
                    members: {
                      orderBy: { position: 'asc' },
                      select: {
                        id: true,
                        pairId: true,
                        playerId: true,
                        position: true,
                        player: { select: playerSelect },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        court: true,
        // group and category are excluded: consumers load categories separately,
        // and groupId is already present on the match row.
      },
      orderBy: [{ category: { createdAt: 'asc' } }, { matchNumber: 'asc' }],
    });
  }

  /**
   * Lightweight per-category completion roll-up powering the tournament guide
   * stepper (group/elimination finished counts, bracket-generated flag).
   * Kept small on purpose — the full match list is far too heavy to fetch on
   * every tournament page just to derive step completion.
   */
  async getProgress(idOrSlug: string) {
    const tournament = await this.prisma.tournament.findFirst({
      where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
      select: { id: true, status: true },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');

    const [categories, matches] = await Promise.all([
      this.prisma.category.findMany({
        where: { tournamentId: tournament.id },
        select: { id: true, name: true, type: true, format: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.categoryMatch.findMany({
        where: { category: { tournamentId: tournament.id } },
        select: {
          categoryId: true,
          round: true,
          status: true,
          score: true,
          _count: { select: { participants: true } },
        },
      }),
    ]);

    const byCategory = new Map<string, typeof matches>();
    for (const match of matches) {
      const list = byCategory.get(match.categoryId);
      if (list) list.push(match);
      else byCategory.set(match.categoryId, [match]);
    }

    return {
      tournamentStatus: tournament.status,
      categories: categories.map((category) => {
        const categoryMatches = byCategory.get(category.id) ?? [];
        const groupMatches = categoryMatches.filter((m) => m.round === 'GROUP');
        // BYE shells auto-finish without being played; they never count
        // toward playoff progress.
        const elimMatches = categoryMatches.filter(
          (m) => m.round !== 'GROUP' && m.score !== 'BYE'
        );
        const hasElimShells = categoryMatches.some((m) => m.round !== 'GROUP');
        // For ROUND_ROBIN_TO_SE, empty elimination shells can exist before the
        // group stage is completed — the bracket only counts as generated once
        // it has been seeded with participants (same rule as
        // CategoriesService.getGroupStageCompletion).
        const elimGenerated =
          hasElimShells &&
          (category.format !== 'ROUND_ROBIN_TO_SE' ||
            categoryMatches.some(
              (m) => m.round !== 'GROUP' && m._count.participants > 0
            ));

        return {
          categoryId: category.id,
          categoryName: category.name,
          categoryType: category.type,
          format: category.format,
          hasGroupStage: groupMatches.length > 0,
          groupTotal: groupMatches.length,
          groupFinished: groupMatches.filter(
            (m) => m.status === MatchStatus.FINISHED
          ).length,
          hasEliminationStage: category.format !== 'ROUND_ROBIN',
          elimGenerated,
          elimTotal: elimMatches.length,
          elimFinished: elimMatches.filter(
            (m) => m.status === MatchStatus.FINISHED
          ).length,
        };
      }),
    };
  }

  // --- Public live scoreboard ---
  async getScoreboard(idOrSlug: string, query: ScoreboardQueryDto) {
    const tournament = await this.prisma.tournament.findFirst({
      where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
      select: { id: true, name: true, slug: true },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');
    const tournamentId = tournament.id;

    const status = (query.status ?? 'IN_PROGRESS') as MatchStatus;
    const includeFinished = query.includeFinished === 'true';
    const courtIds = query.courtIds
      ? query.courtIds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const matches = await this.prisma.categoryMatch.findMany({
      where: {
        category: { tournamentId },
        status: includeFinished
          ? { in: [status, MatchStatus.FINISHED] }
          : status,
        ...(courtIds.length > 0 && { courtId: { in: courtIds } }),
      },
      include: PUBLIC_MATCH_SCORING_INCLUDE,
      orderBy: [{ courtId: 'asc' }, { matchNumber: 'asc' }],
    });

    const normalized = matches.map((m) => normalizeMatchForBroadcast(m));

    // Group by court for the grid layout; matches without a court go to `ungrouped`.
    const courtMap = new Map<
      string,
      {
        court: (typeof normalized)[number]['court'];
        matches: typeof normalized;
      }
    >();
    const ungrouped: typeof normalized = [];
    for (const match of normalized) {
      if (!match.court) {
        ungrouped.push(match);
        continue;
      }
      const key = match.court.id;
      if (!courtMap.has(key)) {
        courtMap.set(key, { court: match.court, matches: [] });
      }
      courtMap.get(key)!.matches.push(match);
    }

    const courts = Array.from(courtMap.values()).sort(
      (a, b) => (a.court?.courtNumber ?? 0) - (b.court?.courtNumber ?? 0)
    );

    return {
      tournament,
      matches: normalized,
      courts,
      ungrouped,
    };
  }

  // --- Courts ---
  async getCourts(tournamentId: string) {
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');

    return this.prisma.tournamentCourt.findMany({
      where: { tournamentId },
      orderBy: { courtNumber: 'asc' },
    });
  }
}
