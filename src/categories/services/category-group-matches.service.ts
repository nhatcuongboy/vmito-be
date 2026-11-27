import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MatchStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PARTICIPANTS_WITH_ROSTER } from '../category-includes';
import { CategoryAccessService } from './category-access.service';

export interface MatchGenerationPreview {
  existingMatches: number;
  scheduledAssignedMatches: number;
  inProgressMatches: number;
  finishedMatches: number;
  canGenerate: boolean;
  requiresForceReplaceScheduledMatches: boolean;
  blockingReason?: 'HAS_STARTED_OR_FINISHED_MATCHES';
}

/** Round-robin group-stage match generation and its regenerate preview. */
@Injectable()
export class CategoryGroupMatchesService {
  constructor(
    private prisma: PrismaService,
    private categoryAccess: CategoryAccessService
  ) {}

  async generateGroupMatches(
    categoryId: string,
    groupId: string,
    userId: string,
    role?: string
  ) {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'STRUCTURE'
    );

    const group = await this.prisma.categoryGroup.findUnique({
      where: { id: groupId },
    });
    if (!group || group.categoryId !== categoryId) {
      throw new NotFoundException('Group not found in this category');
    }

    // Check if matches already exist for this group
    const existingMatches = await this.prisma.categoryMatch.count({
      where: { groupId },
    });
    if (existingMatches > 0) {
      throw new BadRequestException(
        'Matches already exist for this group. Delete them first.'
      );
    }

    const groupRegs = await this.prisma.categoryGroupRegistration.findMany({
      where: { groupId },
      orderBy: { createdAt: 'asc' },
    });

    if (groupRegs.length < 2) {
      throw new BadRequestException(
        'At least 2 registrations are needed to generate matches'
      );
    }

    const regIds = groupRegs.map((gr) => gr.categoryRegistrationId);

    // Generate round-robin matches: n*(n-1)/2
    const matchPairs: { reg1: string; reg2: string }[] = [];

    for (let i = 0; i < regIds.length; i++) {
      for (let j = i + 1; j < regIds.length; j++) {
        matchPairs.push({
          reg1: regIds[i],
          reg2: regIds[j],
        });
      }
    }

    return this.prisma.$transaction(async (tx) => {
      let nextMatchNumber =
        await this.categoryAccess.getNextTournamentMatchNumber(
          category.tournamentId,
          tx
        );
      const created: Awaited<ReturnType<typeof tx.categoryMatch.create>>[] = [];
      for (const mp of matchPairs) {
        const match = await tx.categoryMatch.create({
          data: {
            categoryId,
            groupId,
            round: 'GROUP',
            matchNumber: nextMatchNumber++,
            status: 'SCHEDULED',
            matchFormat: category.matchFormat,
            participants: {
              create: [
                { categoryRegistrationId: mp.reg1, position: 1 },
                { categoryRegistrationId: mp.reg2, position: 2 },
              ],
            },
          },
          include: {
            participants: PARTICIPANTS_WITH_ROSTER,
            court: true,
          },
        });
        created.push(match);
      }
      return created;
    });
  }

  async getGroupMatches(categoryId: string, groupId: string) {
    const group = await this.prisma.categoryGroup.findUnique({
      where: { id: groupId },
    });
    if (!group || group.categoryId !== categoryId) {
      throw new NotFoundException('Group not found in this category');
    }

    return this.prisma.categoryMatch.findMany({
      where: { categoryId, groupId },
      include: {
        participants: PARTICIPANTS_WITH_ROSTER,
        court: true,
      },
      orderBy: { matchNumber: 'asc' },
    });
  }

  async getMatchGenerationPreview(
    categoryId: string,
    userId: string,
    role?: string
  ): Promise<MatchGenerationPreview> {
    await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'STRUCTURE'
    );
    return this.buildMatchGenerationPreview(categoryId);
  }

  async generateAllGroupMatches(
    categoryId: string,
    options: { forceReplaceScheduledMatches?: boolean } | undefined,
    userId: string,
    role?: string
  ) {
    await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'STRUCTURE'
    );

    const preview = await this.buildMatchGenerationPreview(categoryId);
    if (!preview.canGenerate) {
      throw new BadRequestException({
        code: 'HAS_STARTED_OR_FINISHED_MATCHES',
        message:
          'Cannot regenerate matches after any match has started or finished',
      });
    }
    if (
      preview.requiresForceReplaceScheduledMatches &&
      !options?.forceReplaceScheduledMatches
    ) {
      throw new BadRequestException({
        code: 'REQUIRES_FORCE_REPLACE_SCHEDULED_MATCHES',
        message:
          'Regenerating matches will remove existing schedule assignments. Confirm before retrying.',
      });
    }

    const groups = await this.prisma.categoryGroup.findMany({
      where: { categoryId },
      orderBy: { groupNumber: 'asc' },
    });

    if (groups.length === 0) {
      throw new BadRequestException('No groups exist. Create groups first.');
    }

    // Re-generating must start from a clean slate for the group stage: wipe only
    // the previously-generated GROUP matches, so stale matches from an earlier
    // configuration never linger. Cascades to participants and nulls any court's
    // currentMatch reference. Playoff shells (groupId: null, round != GROUP) are
    // owned by the separate "generate elimination shells" flow and are preserved
    // here so regenerating the group stage never wipes a bracket the user built.
    await this.prisma.categoryMatch.deleteMany({
      where: { categoryId, round: 'GROUP' },
    });

    const results: Array<{ group: (typeof groups)[0]; matches: unknown[] }> =
      [];
    for (const group of groups) {
      const matches = await this.generateGroupMatches(
        categoryId,
        group.id,
        userId,
        role
      );
      results.push({ group, matches });
    }

    return results;
  }

  private async buildMatchGenerationPreview(
    categoryId: string
  ): Promise<MatchGenerationPreview> {
    // Scoped to GROUP matches: this preview only backs the group-stage generate
    // flow (getMatchGenerationPreview + generateAllGroupMatches). Playoff shells
    // live in their own flow, so a scheduled shell must not block regenerating
    // the group stage.
    const matches = await this.prisma.categoryMatch.findMany({
      where: { categoryId, round: 'GROUP' },
      select: {
        status: true,
        courtId: true,
        startTime: true,
      },
    });
    const scheduledAssignedMatches = matches.filter(
      (match) =>
        match.status === MatchStatus.SCHEDULED &&
        (match.courtId !== null || match.startTime !== null)
    ).length;
    const inProgressMatches = matches.filter(
      (match) => match.status === MatchStatus.IN_PROGRESS
    ).length;
    const finishedMatches = matches.filter(
      (match) => match.status === MatchStatus.FINISHED
    ).length;
    const canGenerate = inProgressMatches === 0 && finishedMatches === 0;

    return {
      existingMatches: matches.length,
      scheduledAssignedMatches,
      inProgressMatches,
      finishedMatches,
      canGenerate,
      requiresForceReplaceScheduledMatches:
        canGenerate && scheduledAssignedMatches > 0,
      blockingReason: canGenerate
        ? undefined
        : 'HAS_STARTED_OR_FINISHED_MATCHES',
    };
  }
}
