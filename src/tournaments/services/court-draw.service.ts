import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MatchStatus, Prisma } from '@prisma/client';
import {
  TEAM_NAME_SELECT,
  teamName,
} from '../../categories/services/team-name';
import { TournamentAccessService } from '../../common/tournament-access/tournament-access.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  TournamentEventType,
  TournamentsGateway,
} from '../realtime/tournaments.gateway';
import { drawCourts } from './court-draw';
import { ScheduleCourtRulesService } from './schedule-court-rules.service';
import { TournamentChangeNotifierService } from './tournament-change-notifier.service';

const DRAW_INCLUDE = {
  createdBy: { select: { id: true, name: true } },
} satisfies Prisma.TournamentDrawInclude;

const COURT_SELECT = {
  id: true,
  courtNumber: true,
  courtName: true,
} satisfies Prisma.TournamentCourtSelect;

const MATCH_SELECT = {
  id: true,
  matchNumber: true,
  matchCode: true,
  round: true,
  categoryId: true,
  groupId: true,
  startTime: true,
  scheduledDuration: true,
  category: { select: { name: true } },
  court: { select: { ...COURT_SELECT, tournamentVenueId: true } },
  participants: {
    orderBy: { position: 'asc' },
    select: { categoryRegistration: { select: TEAM_NAME_SELECT } },
  },
} satisfies Prisma.CategoryMatchSelect;

type MatchRow = Prisma.CategoryMatchGetPayload<{ select: typeof MATCH_SELECT }>;
type CourtRow = Prisma.TournamentCourtGetPayload<{
  select: typeof COURT_SELECT;
}>;
type DrawRow = Prisma.TournamentDrawGetPayload<{
  include: typeof DRAW_INCLUDE;
}>;

export interface DrawnCourtMatch {
  matchId: string;
  matchNumber: number;
  matchCode: string | null;
  categoryName: string;
  round: string;
  /** Empty for a playoff match whose teams are not known yet. */
  teams: string[];
  startTime: string;
  /** Null when a newly created schedule gave the match its first court. */
  fromCourt: CourtRow | null;
  toCourt: CourtRow;
}

const HISTORY_LIMIT = 20;

/**
 * Court draws of a fixed schedule: redrawing the courts of a saved one, and
 * the record of schedules created with random courts. Host and admin only,
 * like the other schedule routes.
 */
@Injectable()
export class CourtDrawService {
  constructor(
    private prisma: PrismaService,
    private access: TournamentAccessService,
    private courtRules: ScheduleCourtRulesService,
    private gateway: TournamentsGateway,
    private changeNotifier: TournamentChangeNotifierService
  ) {}

  /** Applied court draws, newest first. */
  async getHistory(tournamentId: string, userId: string, role?: string) {
    await this.assertAccess(tournamentId, userId, role);
    const draws = await this.prisma.tournamentDraw.findMany({
      where: { tournamentId, type: 'COURT', status: 'APPLIED' },
      include: DRAW_INCLUDE,
      orderBy: { appliedAt: 'desc' },
      take: HISTORY_LIMIT,
    });
    return draws.map((draw) => this.toResponse(draw));
  }

  /** Propose new courts. Replaces the same user's previous proposal. */
  async createDraw(tournamentId: string, userId: string, role?: string) {
    await this.assertAccess(tournamentId, userId, role);
    const rows = await this.prisma.categoryMatch.findMany({
      where: {
        category: { tournamentId },
        status: MatchStatus.SCHEDULED,
        courtId: { not: null },
        // Players of a match that is due may already be at the court.
        startTime: { gt: new Date() },
        currentCourtMatch: null,
      },
      select: MATCH_SELECT,
      orderBy: [{ startTime: 'asc' }, { court: { courtNumber: 'asc' } }],
    });
    const matches = rows.map((row) => ({
      ...row,
      courtId: row.court!.id,
      venueId: row.court!.tournamentVenueId,
      startTime: row.startTime!,
      duration: row.scheduledDuration,
    }));
    const drawn = drawCourts<(typeof matches)[number]>(
      matches,
      await this.courtRules.load(tournamentId)
    );
    if (drawn.length === 0) {
      throw new BadRequestException({
        code: 'COURT_DRAW_NOTHING_TO_DRAW',
        message: 'No upcoming matches can trade courts',
      });
    }
    const courts = new Map(rows.map((row) => [row.court!.id, row.court!]));
    const draft = await this.replaceDraft(
      tournamentId,
      userId,
      {},
      drawn.map(({ match, courtId }) =>
        this.describe(match, match.court, courts.get(courtId)!)
      )
    );
    return this.toResponse(draft);
  }

  /** Move the matches, all or nothing, and tell the players who moved. */
  async applyDraw(
    tournamentId: string,
    drawId: string,
    userId: string,
    role?: string
  ) {
    await this.assertAccess(tournamentId, userId, role);
    const notifyMatchesMoved = await this.prepareMoved(
      tournamentId,
      drawId,
      userId
    );
    const applied = await this.prisma.$transaction(
      async (tx) => {
        const draw = await tx.tournamentDraw.findFirst({
          where: { id: drawId, tournamentId, type: 'COURT' },
        });
        if (!draw) {
          throw new NotFoundException({
            code: 'COURT_DRAW_NOT_FOUND',
            message: 'Draw not found',
          });
        }
        // Claim it first, so that two requests cannot both apply it.
        const claimed = await tx.tournamentDraw.updateMany({
          where: { id: drawId, status: 'DRAFT' },
          data: { status: 'APPLIED', appliedAt: new Date() },
        });
        if (claimed.count === 0) {
          throw new ConflictException({
            code: 'COURT_DRAW_ALREADY_APPLIED',
            message: 'This draw has already been applied',
          });
        }
        for (const match of this.matchesOf(draw)) {
          // Unmoved matches are checked too: the draw is only free of overlaps
          // while every match in it is still where it was.
          const { count } = await tx.categoryMatch.updateMany({
            where: {
              id: match.matchId,
              status: MatchStatus.SCHEDULED,
              courtId: match.fromCourt?.id ?? '',
              startTime: { equals: new Date(match.startTime), gt: new Date() },
            },
            data: { courtId: match.toCourt.id },
          });
          if (count === 0) {
            throw new ConflictException({
              code: 'COURT_DRAW_SCHEDULE_CHANGED',
              message: 'The schedule has changed since this draw',
            });
          }
        }
        return tx.tournamentDraw.findUniqueOrThrow({
          where: { id: drawId },
          include: DRAW_INCLUDE,
        });
        // One update per match: a full schedule can outlast the default 5 s.
      },
      { timeout: 30_000 }
    );
    this.gateway.notifyTournamentEvent(
      tournamentId,
      TournamentEventType.TOURNAMENT_SCHEDULE_UPDATED,
      {}
    );
    void notifyMatchesMoved();
    return this.toResponse(applied);
  }

  private async prepareMoved(
    tournamentId: string,
    drawId: string,
    userId: string
  ): Promise<() => Promise<void>> {
    const draft = await this.prisma.tournamentDraw.findFirst({
      where: { id: drawId, tournamentId, type: 'COURT', status: 'DRAFT' },
      select: { result: true },
    });
    const matchIds = draft ? this.matchesOf(draft).map((m) => m.matchId) : [];
    return this.changeNotifier.prepareMatches(matchIds, userId);
  }

  /** A schedule was generated with random courts; counts the tries. */
  async startScheduleDraw(
    tournamentId: string,
    scheduleId: string,
    userId: string
  ): Promise<void> {
    await this.replaceDraft(tournamentId, userId, { scheduleId }, []);
  }

  /** That schedule was saved: record the courts it gave out. */
  async recordScheduleDraw(
    tournamentId: string,
    scheduleId: string,
    assignments: { matchId: string; courtId: string }[]
  ): Promise<void> {
    const draft = await this.prisma.tournamentDraw.findFirst({
      where: {
        tournamentId,
        type: 'COURT',
        status: 'DRAFT',
        config: { path: ['scheduleId'], equals: scheduleId },
      },
    });
    if (!draft) return;
    const rows = await this.prisma.categoryMatch.findMany({
      where: { id: { in: assignments.map((a) => a.matchId) } },
      select: MATCH_SELECT,
      orderBy: [{ startTime: 'asc' }, { court: { courtNumber: 'asc' } }],
    });
    await this.prisma.tournamentDraw.update({
      where: { id: draft.id },
      data: {
        status: 'APPLIED',
        appliedAt: new Date(),
        result: this.toResult(
          rows
            .filter((row) => row.court && row.startTime)
            .map((row) => this.describe(row, null, row.court!))
        ),
      },
    });
  }

  private replaceDraft(
    tournamentId: string,
    userId: string,
    config: Prisma.InputJsonObject,
    matches: DrawnCourtMatch[]
  ): Promise<DrawRow> {
    return this.prisma.$transaction(async (tx) => {
      const draft = {
        tournamentId,
        type: 'COURT',
        status: 'DRAFT',
        createdById: userId,
      } as const;
      const previous = await tx.tournamentDraw.aggregate({
        where: draft,
        _max: { attempt: true },
      });
      await tx.tournamentDraw.deleteMany({ where: draft });
      return tx.tournamentDraw.create({
        data: {
          ...draft,
          config,
          result: this.toResult(matches),
          attempt: (previous._max.attempt ?? 0) + 1,
        },
        include: DRAW_INCLUDE,
      });
    });
  }

  private async assertAccess(
    tournamentId: string,
    userId: string,
    role?: string
  ): Promise<void> {
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
      select: { hostId: true },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');
    this.access.assertHostOrAdmin(tournament.hostId, userId, role);
  }

  private describe(
    match: MatchRow,
    from: CourtRow | null,
    to: CourtRow
  ): DrawnCourtMatch {
    const court = ({ id, courtNumber, courtName }: CourtRow): CourtRow => ({
      id,
      courtNumber,
      courtName,
    });
    return {
      matchId: match.id,
      matchNumber: match.matchNumber,
      matchCode: match.matchCode,
      categoryName: match.category.name,
      round: match.round,
      teams: match.participants.map((p) => teamName(p.categoryRegistration)),
      startTime: match.startTime!.toISOString(),
      fromCourt: from && court(from),
      toCourt: court(to),
    };
  }

  private toResult(matches: DrawnCourtMatch[]): Prisma.InputJsonValue {
    return { matches } as unknown as Prisma.InputJsonValue;
  }

  private matchesOf(draw: { result: Prisma.JsonValue }): DrawnCourtMatch[] {
    return (draw.result as unknown as { matches: DrawnCourtMatch[] }).matches;
  }

  private toResponse(draw: DrawRow) {
    return {
      id: draw.id,
      status: draw.status,
      attempt: draw.attempt,
      createdBy: draw.createdBy,
      createdAt: draw.createdAt,
      appliedAt: draw.appliedAt,
      matches: this.matchesOf(draw),
    };
  }
}
