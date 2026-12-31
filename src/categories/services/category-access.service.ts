import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MATCH_SCORING_INCLUDE } from '../scoring/match-include';
import {
  ManageScope,
  TournamentAccessService,
} from '../../common/tournament-access/tournament-access.service';

/**
 * Lookups shared by every category sub-service: ownership-checked reads of a
 * category or match, the scoring-authorized match read (host, admin, assigned
 * referee or RESULTS manager), and tournament-wide match numbering.
 */
@Injectable()
export class CategoryAccessService {
  constructor(
    private prisma: PrismaService,
    private access: TournamentAccessService
  ) {}

  async getNextTournamentMatchNumber(
    tournamentId: string,
    db: Pick<Prisma.TransactionClient, 'categoryMatch'> = this.prisma
  ): Promise<number> {
    const tournamentMatchMax = await db.categoryMatch.aggregate({
      where: { category: { tournamentId } },
      _max: { matchNumber: true },
    });
    return (tournamentMatchMax._max.matchNumber ?? 0) + 1;
  }

  async getCategoryWithOwnership(
    categoryId: string,
    userId: string,
    role: string | undefined,
    scope: ManageScope
  ) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
      include: { tournament: { select: { hostId: true } } },
    });
    if (!category) throw new NotFoundException('Category not found');
    await this.access.assertManageAccess({
      tournamentId: category.tournamentId,
      hostId: category.tournament.hostId,
      userId,
      role,
      scope,
    });
    return category;
  }

  async getMatchWithOwnership(
    matchId: string,
    userId: string,
    role: string | undefined,
    scope: ManageScope
  ) {
    const match = await this.prisma.categoryMatch.findUnique({
      where: { id: matchId },
      include: {
        category: { include: { tournament: { select: { hostId: true } } } },
        participants: true,
        court: true,
        group: true,
      },
    });
    if (!match) throw new NotFoundException('Match not found');
    await this.access.assertManageAccess({
      tournamentId: match.category.tournamentId,
      hostId: match.category.tournament.hostId,
      userId,
      role,
      scope,
    });
    return match;
  }

  /**
   * Like getMatchWithOwnership, but also authorizes the referee assigned to the
   * match (a TournamentUmpire linked to the requesting user). Used for
   * start/score/undo/end. Destructive/schedule ops keep getMatchWithOwnership.
   */
  async getMatchForScoring(matchId: string, userId: string, role?: string) {
    const match = await this.prisma.categoryMatch.findUnique({
      where: { id: matchId },
      include: MATCH_SCORING_INCLUDE,
    });
    if (!match) throw new NotFoundException('Match not found');
    if (!(await this.canScore(match, userId, role))) {
      throw new ForbiddenException(
        'You are not authorized to score this match'
      );
    }
    return match;
  }

  /** Whether the user may score the match; false when it does not exist. */
  async canScoreMatch(
    matchId: string,
    userId: string,
    role?: string
  ): Promise<boolean> {
    const match = await this.prisma.categoryMatch.findUnique({
      where: { id: matchId },
      select: {
        referee: { select: { userId: true } },
        category: {
          select: {
            tournamentId: true,
            tournament: { select: { hostId: true } },
          },
        },
      },
    });
    return !!match && this.canScore(match, userId, role);
  }

  /** The assigned referee, the host, an admin or a RESULTS manager. */
  private async canScore(
    match: {
      referee: { userId: string | null } | null;
      category: { tournamentId: string; tournament: { hostId: string } };
    },
    userId: string,
    role?: string
  ): Promise<boolean> {
    const { tournamentId, tournament } = match.category;
    if (
      role === 'ADMIN' ||
      tournament.hostId === userId ||
      match.referee?.userId === userId
    ) {
      return true;
    }
    return this.access.hasManageAccess({
      tournamentId,
      hostId: tournament.hostId,
      userId,
      role,
      scope: 'RESULTS',
    });
  }
}
