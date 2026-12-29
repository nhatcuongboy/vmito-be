import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Category, CategoryFormat, MatchStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PARTICIPANTS_WITH_ROSTER } from '../category-includes';
import {
  BRACKET_TRANSACTION_OPTIONS,
  buildFormatForRound,
  collectGroupQualifiers,
  determineRoundNames,
  nextPowerOf2,
} from './bracket-layout';
import { CategoryAccessService } from './category-access.service';
import { CategoryGroupsService } from './category-groups.service';
import { CategoryDoubleEliminationService } from './category-double-elimination.service';
import { CategorySingleEliminationService } from './category-single-elimination.service';
import { CategoryStageDrawService } from './category-stage-draw.service';
import {
  directSeedOrder,
  drawQualifierOrder,
  isRandomSeeding,
} from './stage-draw';

type Db = Prisma.TransactionClient;

/**
 * Elimination-stage orchestration: group-stage completion, building the
 * knockout from group qualifiers or registrations (single or double
 * elimination), and the pre-created playoff shells. Every multi-row bracket
 * write runs in one transaction, so a failure part-way never leaves a
 * half-built bracket behind.
 */
@Injectable()
export class CategoryBracketService {
  constructor(
    private prisma: PrismaService,
    private categoryAccess: CategoryAccessService,
    private groups: CategoryGroupsService,
    private singleElimination: CategorySingleEliminationService,
    private doubleElimination: CategoryDoubleEliminationService,
    private stageDraws: CategoryStageDrawService
  ) {}

  async getEliminationMatches(categoryId: string) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    if (!category) throw new NotFoundException('Category not found');

    return this.prisma.categoryMatch.findMany({
      where: { categoryId, groupId: null, round: { not: 'GROUP' } },
      include: {
        participants: PARTICIPANTS_WITH_ROSTER,
        court: true,
      },
      orderBy: { matchNumber: 'asc' },
    });
  }

  async getGroupStageCompletion(
    categoryId: string,
    userId: string,
    role?: string
  ) {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'STRUCTURE'
    );

    // RRSE always has a group stage by definition; don't require the stale
    // `hasGroupStage` flag (see completeGroupStage for why it can be false).
    const isRoundRobinToElimination =
      category.format === CategoryFormat.ROUND_ROBIN_TO_SE;

    if (!isRoundRobinToElimination) {
      return {
        categoryId,
        categoryName: category.name,
        isEligible: false,
        isCompleted: false,
        canGenerateBracket: false,
        hasBracket: false,
        totalGroupMatches: 0,
        finishedGroupMatches: 0,
        unfinishedGroupMatches: 0,
      };
    }

    const [
      totalGroupMatches,
      finishedGroupMatches,
      eliminationMatchCount,
      eliminationParticipantCount,
    ] = await Promise.all([
      this.prisma.categoryMatch.count({
        where: { categoryId, round: 'GROUP' },
      }),
      this.prisma.categoryMatch.count({
        where: { categoryId, round: 'GROUP', status: 'FINISHED' },
      }),
      this.prisma.categoryMatch.count({
        where: {
          categoryId,
          round: { not: 'GROUP' },
        },
      }),
      this.prisma.categoryMatchParticipant.count({
        where: {
          match: {
            categoryId,
            round: { not: 'GROUP' },
          },
        },
      }),
    ]);

    const isCompleted =
      totalGroupMatches > 0 && finishedGroupMatches === totalGroupMatches;
    const hasBracket = eliminationMatchCount > 0;
    const hasGeneratedBracket = eliminationParticipantCount > 0;

    return {
      categoryId,
      categoryName: category.name,
      isEligible: true,
      isCompleted,
      canGenerateBracket: isCompleted && !hasGeneratedBracket,
      hasBracket,
      totalGroupMatches,
      finishedGroupMatches,
      unfinishedGroupMatches: totalGroupMatches - finishedGroupMatches,
    };
  }

  async completeGroupStage(categoryId: string, userId: string, role?: string) {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'STRUCTURE'
    );

    // A ROUND_ROBIN_TO_SE category always feeds its groups into the bracket,
    // regardless of the `hasGroupStage` column — that flag defaults to false and
    // is only maintained by the create/update paths, so a category whose format
    // was set another way can have it stale. Trusting it alone made this branch
    // fall through to direct elimination and seed ALL registrations (a 16-slot
    // R16 bracket) instead of the group winners. Gate on the format instead.
    // The flag is wrong the other way round for DOUBLE_ELIMINATION: create and
    // update set it for every format but SINGLE_ELIMINATION, which sent double
    // elimination looking for qualifiers of groups that do not exist.
    const usesGroupStage =
      category.format === CategoryFormat.ROUND_ROBIN_TO_SE ||
      (category.hasGroupStage &&
        category.format !== CategoryFormat.DOUBLE_ELIMINATION);
    const isRandom = isRandomSeeding(category);

    if (usesGroupStage) {
      let qualifiers = await this.collectGroupQualifiers(
        categoryId,
        category.winnersPerGroup || 2
      );
      if (isRandom) {
        const groupCount = await this.prisma.categoryGroup.count({
          where: { categoryId },
        });
        qualifiers = drawQualifierOrder(qualifiers, groupCount);
      }

      // Fill the pre-created shells (preserving any assigned court/time). Fall
      // back to a full regen when shells are absent or no longer match. A
      // random draw also replaces an earlier, unplayed one: filling only the
      // gaps of another draw could place a team twice.
      const filled = await this.singleElimination.fillEliminationBracket(
        categoryId,
        qualifiers,
        { replace: isRandom }
      );
      const generated = filled
        ? null
        : await this.singleElimination.generateEliminationBracket(
            categoryId,
            qualifiers
          );
      if (isRandom) await this.recordDraw(category, qualifiers, userId);
      return generated ?? this.getEliminationMatches(categoryId);
    }

    // Direct elimination from all registrations
    const registrations = await this.prisma.categoryRegistration.findMany({
      where: { categoryId },
      orderBy: { createdAt: 'asc' },
    });

    if (registrations.length < 2) {
      throw new BadRequestException('At least 2 registrations are needed');
    }

    const registrationIds = directSeedOrder(
      category,
      registrations.map((r) => r.id)
    );
    if (category.format === CategoryFormat.DOUBLE_ELIMINATION) {
      await this.doubleElimination.generateDoubleEliminationBracket(
        categoryId,
        registrationIds
      );
      if (isRandom) await this.recordDraw(category, registrationIds, userId);
      return this.getEliminationMatches(categoryId);
    }

    const generated = await this.singleElimination.generateEliminationBracket(
      categoryId,
      registrationIds
    );
    if (isRandom) await this.recordDraw(category, registrationIds, userId);
    return generated;
  }

  private recordDraw(
    category: Category,
    order: (string | null)[],
    userId?: string
  ): Promise<void> {
    return this.stageDraws.recordBracketDraw(
      category,
      order.filter((id): id is string => id !== null),
      userId
    );
  }

  /**
   * Check every group match is finished, then interleave each group's top
   * `winnersPerGroup` (see collectGroupQualifiers) into bracket seed order.
   */
  private async collectGroupQualifiers(
    categoryId: string,
    winnersPerGroup: number
  ): Promise<(string | null)[]> {
    const unfinishedMatches = await this.prisma.categoryMatch.count({
      where: {
        categoryId,
        round: 'GROUP',
        status: { not: 'FINISHED' },
      },
    });

    if (unfinishedMatches > 0) {
      throw new BadRequestException(
        `${unfinishedMatches} group match(es) are not finished yet`
      );
    }

    const groups = await this.prisma.categoryGroup.findMany({
      where: { categoryId },
      orderBy: { groupNumber: 'asc' },
    });

    // Compute each group's standings once (the rank loop reads several
    // positions per group).
    const groupStandings = await Promise.all(
      groups.map((group) => this.groups.getGroupStandings(categoryId, group.id))
    );

    const qualifiers = collectGroupQualifiers(groupStandings, winnersPerGroup);

    if (qualifiers.filter((winner) => winner !== null).length < 2) {
      throw new BadRequestException(
        'Not enough winners to generate elimination bracket'
      );
    }
    return qualifiers;
  }

  /**
   * Idempotently make sure a category's playoff/elimination matches exist so the
   * schedule generator can lay them out alongside the group stage. Safe to call
   * repeatedly (re-runs of "auto-generate schedule").
   *   - Group-stage categories (ROUND_ROBIN_TO_SE): pre-create empty bracket
   *     shells; completeGroupStage later fills them with the advancing teams
   *     while preserving any court/time already assigned.
   *   - Direct knockout (SINGLE_ELIMINATION / DOUBLE_ELIMINATION): build the real
   *     bracket from registrations, since the participants are already known.
   *   - Pure ROUND_ROBIN (no playoff stage): no-op.
   */
  async ensurePlayoffMatches(categoryId: string): Promise<void> {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    if (!category) return;

    if (
      category.hasGroupStage &&
      category.format !== CategoryFormat.DOUBLE_ELIMINATION
    ) {
      await this.ensureEliminationShells(categoryId);
      return;
    }

    if (
      category.format !== CategoryFormat.SINGLE_ELIMINATION &&
      category.format !== CategoryFormat.DOUBLE_ELIMINATION
    ) {
      return; // pure round-robin has no playoff stage
    }

    // Idempotent guard: generateEliminationBracket / generateDoubleEliminationBracket
    // wipe and recreate matches, so only build when the category has none yet.
    const existing = await this.prisma.categoryMatch.count({
      where: { categoryId },
    });
    if (existing > 0) return;

    const registrations = await this.prisma.categoryRegistration.findMany({
      where: { categoryId },
      orderBy: { createdAt: 'asc' },
    });
    if (registrations.length < 2) return;

    const regIds = directSeedOrder(
      category,
      registrations.map((r) => r.id)
    );
    if (category.format === CategoryFormat.DOUBLE_ELIMINATION) {
      await this.doubleElimination.generateDoubleEliminationBracket(
        categoryId,
        regIds
      );
    } else {
      await this.singleElimination.generateEliminationBracket(
        categoryId,
        regIds
      );
    }
    if (isRandomSeeding(category)) await this.recordDraw(category, regIds);
  }

  /**
   * Create (or re-create) the playoff bracket shells for a ROUND_ROBIN_TO_SE
   * category. Backs the explicit "Phát sinh trận vòng loại" button, decoupled
   * from group-match generation. Safe to call repeatedly: wipes the existing
   * (unscored) shells and rebuilds them to match the current advancing-teams
   * config, but refuses once any playoff match has been started/scored so a
   * live bracket is never destroyed.
   */
  async regenerateEliminationShells(
    categoryId: string,
    userId: string,
    role?: string
  ) {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'STRUCTURE'
    );

    if (category.format !== CategoryFormat.ROUND_ROBIN_TO_SE) {
      throw new BadRequestException(
        'Only round-robin-to-single-elimination categories have a playoff bracket'
      );
    }

    // Never overwrite a bracket that has already been played: block the rebuild
    // if any elimination match is in progress or carries a real result. Auto-BYE
    // matches (status FINISHED, score 'BYE') are not "played" — they're just
    // seeding artefacts, so they must not block regeneration.
    const scored = await this.prisma.categoryMatch.count({
      where: {
        categoryId,
        groupId: null,
        round: { not: 'GROUP' },
        OR: [
          { status: MatchStatus.IN_PROGRESS },
          { AND: [{ score: { not: null } }, { score: { not: 'BYE' } }] },
        ],
      },
    });
    if (scored > 0) {
      throw new BadRequestException({
        code: 'HAS_SCORED_ELIMINATION',
        message:
          'Cannot regenerate the playoff bracket after a playoff match has been started or scored',
      });
    }

    // Wipe the existing (unscored) shells and rebuild them fresh against the
    // current advancing-teams configuration, as one atomic swap.
    await this.prisma.$transaction(async (tx) => {
      await tx.categoryMatch.deleteMany({
        where: { categoryId, groupId: null, round: { not: 'GROUP' } },
      });
      await this.createEliminationShells(categoryId, tx);
    }, BRACKET_TRANSACTION_OPTIONS);

    return this.getEliminationMatches(categoryId);
  }

  /**
   * Pre-create the whole elimination bracket as empty "shells" (0 participants)
   * so it can be scheduled and displayed (with seed/feeder labels) before the
   * group stage finishes. Idempotent: skips if any elimination match already
   * exists. Only applies to group-stage → playoff categories.
   */
  async ensureEliminationShells(categoryId: string): Promise<void> {
    return this.createEliminationShells(categoryId, this.prisma);
  }

  private async createEliminationShells(
    categoryId: string,
    db: Db
  ): Promise<void> {
    const category = await db.category.findUnique({
      where: { id: categoryId },
    });
    // Only the group-stage → single-elimination format pre-creates a playoff
    // bracket. A pure ROUND_ROBIN also has hasGroupStage = true but must never
    // get a knockout bracket, so gate strictly on the format here.
    if (!category || category.format !== CategoryFormat.ROUND_ROBIN_TO_SE) {
      return;
    }

    // Mirror completeGroupStage so these shells match the bracket that will
    // later be filled with the advancing teams: the group count comes from the
    // actual groups (the `groupCount` column is often unset — the format wizard
    // only persists winnersPerGroup), and winnersPerGroup defaults to 2 when
    // unset (same `|| 2` fallback used by completeGroupStage / getGroupWinners).
    let groupCount = await db.categoryGroup.count({
      where: { categoryId },
    });
    if (groupCount < 1) groupCount = category.groupCount ?? 0;
    const winnersPerGroup = category.winnersPerGroup || 2;
    const n = groupCount * winnersPerGroup;
    if (n < 2) return;

    const existing = await db.categoryMatch.count({
      where: { categoryId, groupId: null, round: { not: 'GROUP' } },
    });
    if (existing > 0) return; // idempotent

    const bracketSize = nextPowerOf2(n);
    const totalRounds = Math.log2(bracketSize);
    if (totalRounds < 1) return;
    const roundNames = determineRoundNames(totalRounds);
    const formatForRound = buildFormatForRound(category);

    let globalMatchNumber =
      await this.categoryAccess.getNextTournamentMatchNumber(
        category.tournamentId,
        db
      );

    // First round (most matches) gets the lowest numbers, then later rounds,
    // matching the numbering generateEliminationBracket / feeder logic expect.
    const shells: Prisma.CategoryMatchCreateManyInput[] = [];
    for (let round = 0; round < totalRounds; round++) {
      const matchesInRound = bracketSize / Math.pow(2, round + 1);
      for (let i = 0; i < matchesInRound; i++) {
        shells.push({
          categoryId,
          round: roundNames[round],
          matchNumber: globalMatchNumber++,
          status: 'SCHEDULED',
          matchFormat: formatForRound(roundNames[round]),
        });
      }
    }

    if (category.thirdPlaceMatch && totalRounds >= 2) {
      shells.push({
        categoryId,
        round: '3RD',
        matchNumber: globalMatchNumber++,
        status: 'SCHEDULED',
        matchFormat: formatForRound('3RD'),
      });
    }

    // One statement: the shells appear together or not at all.
    await db.categoryMatch.createMany({ data: shells });
  }
}
