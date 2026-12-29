import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateGroupDrawDto } from '../dto/create-group-draw.dto';
import { buildBracketSlots } from './bracket-layout';
import { CategoryAccessService } from './category-access.service';
import { drawGroups } from './stage-draw';
import { TEAM_NAME_SELECT, teamName } from './team-name';

const DRAW_INCLUDE = {
  createdBy: { select: { id: true, name: true } },
} satisfies Prisma.TournamentDrawInclude;

type DrawRow = Prisma.TournamentDrawGetPayload<{
  include: typeof DRAW_INCLUDE;
}>;

export interface DrawEntry {
  id: string;
  name: string;
  /** The host put this team in another group after the draw. */
  moved?: boolean;
}

/** A group with its teams, or a first-round match (one entry is a BYE). */
export interface DrawSection {
  name: string | null;
  entries: DrawEntry[];
}

export interface StageDrawResponse {
  id: string;
  type: string;
  status: string;
  attempt: number;
  createdBy: { id: string; name: string } | null;
  createdAt: Date;
  appliedAt: Date | null;
  sections: DrawSection[];
}

const HISTORY_LIMIT = 20;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * Group draws, and the record of every group and bracket draw.
 *
 * A group draw only proposes an arrangement: the host may still move teams and
 * then saves through the ordinary group routes. `confirmGroupDraw` afterwards
 * compares what was saved with what was drawn, so manual moves stay visible.
 */
@Injectable()
export class CategoryStageDrawService {
  constructor(
    private prisma: PrismaService,
    private categoryAccess: CategoryAccessService
  ) {}

  /** Applied group and bracket draws, newest first. */
  async getHistory(
    categoryId: string,
    userId: string,
    role?: string
  ): Promise<StageDrawResponse[]> {
    await this.assertAccess(categoryId, userId, role);
    const draws = await this.prisma.tournamentDraw.findMany({
      where: {
        categoryId,
        type: { in: ['GROUP', 'BRACKET'] },
        status: 'APPLIED',
      },
      include: DRAW_INCLUDE,
      orderBy: { appliedAt: 'desc' },
      take: HISTORY_LIMIT,
    });
    return draws.map((draw) => this.toResponse(draw));
  }

  /** Draw a proposal. Replaces the same user's previous unsaved one. */
  async createGroupDraw(
    categoryId: string,
    dto: CreateGroupDrawDto,
    userId: string,
    role?: string
  ): Promise<StageDrawResponse> {
    const { tournamentId } = await this.assertAccess(categoryId, userId, role);
    const { registrationIds, groupCount } = dto;
    if (groupCount > Math.floor(registrationIds.length / 2)) {
      throw new BadRequestException({
        code: 'GROUP_DRAW_TOO_MANY_GROUPS',
        message: 'Every group needs at least two teams',
      });
    }
    const names = await this.teamNames(categoryId);
    // The host is looking at an outdated team list; drawing it would leave
    // teams out or bring deleted ones back.
    if (
      names.size !== registrationIds.length ||
      registrationIds.some((id) => !names.has(id))
    ) {
      throw new ConflictException({
        code: 'GROUP_DRAW_TEAMS_CHANGED',
        message: 'The teams of this category have changed',
      });
    }

    const seeded = dto.seeded ?? false;
    const sections: DrawSection[] = drawGroups(registrationIds, groupCount, {
      seeded,
    }).map((ids, index) => ({
      name: LETTERS[index] ?? String(index + 1),
      entries: ids.map((id) => ({ id, name: names.get(id)! })),
    }));

    return this.prisma.$transaction(async (tx) => {
      const draft = {
        categoryId,
        type: 'GROUP',
        status: 'DRAFT',
        createdById: userId,
      } as const;
      const previous = await tx.tournamentDraw.aggregate({
        where: draft,
        _max: { attempt: true },
      });
      await tx.tournamentDraw.deleteMany({ where: draft });
      const created = await tx.tournamentDraw.create({
        data: {
          ...draft,
          tournamentId,
          config: { groupCount, seeded },
          result: { sections } as unknown as Prisma.InputJsonValue,
          attempt: (previous._max.attempt ?? 0) + 1,
        },
        include: DRAW_INCLUDE,
      });
      return this.toResponse(created);
    });
  }

  /**
   * Record that the groups saved now came from this draw. Safe to repeat, as
   * the app retries a save as a whole.
   */
  async confirmGroupDraw(
    categoryId: string,
    drawId: string,
    userId: string,
    role?: string
  ): Promise<StageDrawResponse> {
    await this.assertAccess(categoryId, userId, role);
    const draw = await this.prisma.tournamentDraw.findFirst({
      where: { id: drawId, categoryId, type: 'GROUP' },
      include: DRAW_INCLUDE,
    });
    if (!draw) {
      throw new NotFoundException({
        code: 'GROUP_DRAW_NOT_FOUND',
        message: 'Draw not found',
      });
    }
    if (draw.status === 'APPLIED') return this.toResponse(draw);

    const groups = await this.prisma.categoryGroup.findMany({
      where: { categoryId },
      orderBy: { groupNumber: 'asc' },
      select: {
        name: true,
        registrations: {
          orderBy: { createdAt: 'asc' },
          select: { categoryRegistration: { select: TEAM_NAME_SELECT } },
        },
      },
    });
    const drawn = this.sectionsOf(draw);
    if (groups.length !== drawn.length) {
      throw new ConflictException({
        code: 'GROUP_DRAW_NOT_SAVED',
        message: 'Save the drawn groups before confirming the draw',
      });
    }
    const drawnGroup = new Map(
      drawn.flatMap((section, index) =>
        section.entries.map((entry) => [entry.id, index] as const)
      )
    );
    const sections: DrawSection[] = groups.map((group, index) => ({
      name: group.name,
      entries: group.registrations.map(({ categoryRegistration: team }) => ({
        id: team.id,
        name: teamName(team),
        ...(drawnGroup.get(team.id) !== index && { moved: true }),
      })),
    }));

    const applied = await this.prisma.tournamentDraw.update({
      where: { id: drawId },
      data: {
        status: 'APPLIED',
        appliedAt: new Date(),
        result: { sections } as unknown as Prisma.InputJsonValue,
      },
      include: DRAW_INCLUDE,
    });
    return this.toResponse(applied);
  }

  /** Record a randomly seeded bracket that was just built from `order`. */
  async recordBracketDraw(
    category: { id: string; tournamentId: string },
    order: string[],
    userId?: string
  ): Promise<void> {
    const names = await this.teamNames(category.id);
    const { slots } = buildBracketSlots(order);
    const sections: DrawSection[] = [];
    for (let i = 0; i < slots.length; i += 2) {
      const entries = [slots[i], slots[i + 1]]
        .filter((id): id is string => id !== null)
        .map((id) => ({ id, name: names.get(id) ?? '' }));
      if (entries.length > 0) sections.push({ name: null, entries });
    }
    const where = { categoryId: category.id, type: 'BRACKET' } as const;
    const earlier = await this.prisma.tournamentDraw.count({ where });
    await this.prisma.tournamentDraw.create({
      data: {
        ...where,
        tournamentId: category.tournamentId,
        status: 'APPLIED',
        appliedAt: new Date(),
        config: {},
        result: { sections } as unknown as Prisma.InputJsonValue,
        // Every bracket draw takes effect at once, so this counts them all.
        attempt: earlier + 1,
        createdById: userId,
      },
    });
  }

  private assertAccess(categoryId: string, userId: string, role?: string) {
    return this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'STRUCTURE'
    );
  }

  private async teamNames(categoryId: string): Promise<Map<string, string>> {
    const teams = await this.prisma.categoryRegistration.findMany({
      where: { categoryId },
      select: TEAM_NAME_SELECT,
    });
    return new Map(teams.map((team) => [team.id, teamName(team)]));
  }

  private sectionsOf(draw: { result: Prisma.JsonValue }): DrawSection[] {
    return (draw.result as unknown as { sections: DrawSection[] }).sections;
  }

  private toResponse(draw: DrawRow): StageDrawResponse {
    return {
      id: draw.id,
      type: draw.type,
      status: draw.status,
      attempt: draw.attempt,
      createdBy: draw.createdBy,
      createdAt: draw.createdAt,
      appliedAt: draw.appliedAt,
      sections: this.sectionsOf(draw),
    };
  }
}
