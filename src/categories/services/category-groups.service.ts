import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { REGISTRATION_ROSTER_INCLUDE } from '../category-includes';
import {
  computeStandings,
  resolveStandingsConfig,
  StandingsMatchInput,
} from '../scoring/standings';
import { CategoryAccessService } from './category-access.service';

/** Category groups: CRUD, registration assignment and group standings. */
@Injectable()
export class CategoryGroupsService {
  constructor(
    private prisma: PrismaService,
    private categoryAccess: CategoryAccessService
  ) {}

  async getGroups(categoryId: string) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    if (!category) throw new NotFoundException('Category not found');

    return this.prisma.categoryGroup.findMany({
      where: { categoryId },
      include: {
        registrations: {
          include: {
            categoryRegistration: { include: REGISTRATION_ROSTER_INCLUDE },
          },
        },
        _count: { select: { registrations: true, matches: true } },
      },
      orderBy: { groupNumber: 'asc' },
    });
  }

  async createGroups(categoryId: string, userId: string, role?: string) {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'STRUCTURE'
    );

    const groupCount = category.groupCount;
    if (!groupCount || groupCount < 1) {
      throw new BadRequestException(
        'Category groupCount must be set before creating groups'
      );
    }

    const existingGroups = await this.prisma.categoryGroup.count({
      where: { categoryId },
    });
    if (existingGroups > 0) {
      throw new BadRequestException(
        'Groups already exist for this category. Delete them first.'
      );
    }

    const groupNames = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const groups: { categoryId: string; groupNumber: number; name: string }[] =
      [];
    for (let i = 0; i < groupCount; i++) {
      groups.push({
        categoryId,
        groupNumber: i + 1,
        name: groupNames[i] || String(i + 1),
      });
    }

    await this.prisma.categoryGroup.createMany({ data: groups });

    return this.getGroups(categoryId);
  }

  async updateGroup(
    categoryId: string,
    groupId: string,
    data: { name?: string },
    userId: string,
    role?: string
  ) {
    await this.categoryAccess.getCategoryWithOwnership(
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

    return this.prisma.categoryGroup.update({
      where: { id: groupId },
      data: { name: data.name },
      include: {
        _count: { select: { registrations: true, matches: true } },
      },
    });
  }

  async deleteGroup(
    categoryId: string,
    groupId: string,
    userId: string,
    role?: string
  ) {
    await this.categoryAccess.getCategoryWithOwnership(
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

    await this.prisma.categoryGroup.delete({ where: { id: groupId } });
    return { message: 'Group deleted successfully' };
  }

  async assignRegistrationToGroup(
    categoryId: string,
    groupId: string,
    categoryRegistrationId: string,
    userId: string,
    role?: string
  ) {
    await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );

    const group = await this.prisma.categoryGroup.findUnique({
      where: { id: groupId },
    });
    if (!group || group.categoryId !== categoryId) {
      throw new NotFoundException('Group not found in this category');
    }

    const registration = await this.prisma.categoryRegistration.findUnique({
      where: { id: categoryRegistrationId },
    });
    if (!registration || registration.categoryId !== categoryId) {
      throw new NotFoundException('Registration not found in this category');
    }

    // Check if already assigned to this group
    const existing = await this.prisma.categoryGroupRegistration.findFirst({
      where: { groupId, categoryRegistrationId },
    });
    if (existing) {
      throw new BadRequestException(
        'Registration is already assigned to this group'
      );
    }

    return this.prisma.categoryGroupRegistration.create({
      data: { groupId, categoryRegistrationId },
      include: {
        categoryRegistration: { include: REGISTRATION_ROSTER_INCLUDE },
      },
    });
  }

  async bulkAssignRegistrations(
    categoryId: string,
    groupId: string,
    categoryRegistrationIds: string[],
    userId: string,
    role?: string
  ) {
    await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );

    const group = await this.prisma.categoryGroup.findUnique({
      where: { id: groupId },
    });
    if (!group || group.categoryId !== categoryId) {
      throw new NotFoundException('Group not found in this category');
    }

    const results = await this.prisma.$transaction(async (tx) => {
      const created: Awaited<
        ReturnType<typeof tx.categoryGroupRegistration.create>
      >[] = [];
      for (const regId of categoryRegistrationIds) {
        const rec = await tx.categoryGroupRegistration.create({
          data: { groupId, categoryRegistrationId: regId },
          include: {
            categoryRegistration: { include: REGISTRATION_ROSTER_INCLUDE },
          },
        });
        created.push(rec);
      }
      return created;
    });

    return results;
  }

  async autoAssignRegistrations(
    categoryId: string,
    options: { shuffle?: boolean; strategy?: string },
    userId: string,
    role?: string
  ) {
    await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );

    const registrations = await this.prisma.categoryRegistration.findMany({
      where: { categoryId },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });

    const groups = await this.prisma.categoryGroup.findMany({
      where: { categoryId },
      orderBy: { groupNumber: 'asc' },
    });

    if (groups.length === 0) {
      throw new BadRequestException('No groups exist. Create groups first.');
    }

    // Clear existing assignments
    await this.prisma.categoryGroupRegistration.deleteMany({
      where: { groupId: { in: groups.map((g) => g.id) } },
    });

    const regIds = registrations.map((r) => r.id);

    // Optional shuffle (Fisher-Yates)
    const shuffle = options.shuffle !== false; // default true
    if (shuffle) {
      for (let i = regIds.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [regIds[i], regIds[j]] = [regIds[j], regIds[i]];
      }
    }

    // Distribute using strategy
    const assignments: Record<string, string[]> = {};
    groups.forEach((g) => (assignments[g.id] = []));

    const strategy = options.strategy || 'round-robin';

    if (strategy === 'sequential' || strategy === 'balanced') {
      const base = Math.floor(regIds.length / groups.length);
      const remainder = regIds.length % groups.length;
      let idx = 0;
      groups.forEach((group, gi) => {
        const count = base + (gi < remainder ? 1 : 0);
        assignments[group.id] = regIds.slice(idx, idx + count);
        idx += count;
      });
    } else {
      // round-robin (default)
      regIds.forEach((regId, i) => {
        const group = groups[i % groups.length];
        assignments[group.id].push(regId);
      });
    }

    // Create all assignments in a transaction
    const allAssignments: {
      groupId: string;
      categoryRegistrationId: string;
    }[] = [];
    for (const [gId, regIdList] of Object.entries(assignments)) {
      for (const categoryRegistrationId of regIdList) {
        allAssignments.push({ groupId: gId, categoryRegistrationId });
      }
    }

    // Use interactive transaction for creation
    const results = await this.prisma.$transaction(async (tx) => {
      const created: Awaited<
        ReturnType<typeof tx.categoryGroupRegistration.create>
      >[] = [];
      for (const a of allAssignments) {
        const rec = await tx.categoryGroupRegistration.create({
          data: {
            groupId: a.groupId,
            categoryRegistrationId: a.categoryRegistrationId,
          },
          include: {
            categoryRegistration: { include: REGISTRATION_ROSTER_INCLUDE },
          },
        });
        created.push(rec);
      }
      return created;
    });

    // Group results by groupId
    const grouped: Record<string, typeof results> = {};
    for (const result of results) {
      const gId = result.groupId;
      if (!grouped[gId]) grouped[gId] = [];
      grouped[gId].push(result);
    }

    return grouped;
  }

  async removeRegistrationFromGroup(
    categoryId: string,
    groupId: string,
    registrationId: string,
    userId: string,
    role?: string
  ) {
    await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );

    const groupReg = await this.prisma.categoryGroupRegistration.findFirst({
      where: { groupId, categoryRegistrationId: registrationId },
    });
    if (!groupReg) {
      throw new NotFoundException('Registration not found in this group');
    }

    await this.prisma.categoryGroupRegistration.delete({
      where: { id: groupReg.id },
    });
    return { message: 'Registration removed from group successfully' };
  }

  async getGroupStandings(categoryId: string, groupId: string) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    if (!category) throw new NotFoundException('Category not found');

    const group = await this.prisma.categoryGroup.findUnique({
      where: { id: groupId },
    });
    if (!group || group.categoryId !== categoryId) {
      throw new NotFoundException('Group not found in this category');
    }

    // Point values + tiebreaker config (supports both RR and RR→SE configs).
    const standingsConfig = resolveStandingsConfig(
      category.formatConfig as Record<string, unknown> | null
    );

    // Ordered by createdAt so the deterministic seed (entrant index) is stable.
    const groupRegs = await this.prisma.categoryGroupRegistration.findMany({
      where: { groupId },
      orderBy: { createdAt: 'asc' },
      include: {
        categoryRegistration: { include: REGISTRATION_ROSTER_INCLUDE },
      },
    });

    // Cancelled matches are pulled in too so cancelledMatchPoints can apply.
    // Ordered oldest-first (by finish time, then match number) so the recent-form
    // streak reflects chronological play order.
    const settledMatches = await this.prisma.categoryMatch.findMany({
      where: { groupId, status: { in: ['FINISHED', 'CANCELLED'] } },
      orderBy: [{ endTime: 'asc' }, { matchNumber: 'asc' }],
      include: { participants: true },
    });

    const matchInputs: StandingsMatchInput[] = settledMatches.map((m) => ({
      participants: m.participants.map((p) => ({
        categoryRegistrationId: p.categoryRegistrationId,
        position: p.position,
      })),
      player1Score: m.player1Score,
      player2Score: m.player2Score,
      player1Points: m.player1Points,
      player2Points: m.player2Points,
      sets: Array.isArray(m.sets)
        ? (m.sets as Array<{ player1Score?: number; player2Score?: number }>)
        : null,
      winnerId: m.winnerId,
      isDraw: m.isDraw,
      isForfeit: m.isForfeit,
      isCancelled: m.status === 'CANCELLED',
    }));

    const rows = computeStandings(
      groupRegs.map((gr) => ({
        categoryRegistrationId: gr.categoryRegistrationId,
      })),
      matchInputs,
      standingsConfig
    );

    // Re-attach the registration objects expected by the API response.
    const registrationById = new Map(
      groupRegs.map((gr) => [
        gr.categoryRegistrationId,
        gr.categoryRegistration,
      ])
    );
    const standings = rows.map((row) => ({
      ...row,
      registration: registrationById.get(row.categoryRegistrationId) ?? null,
    }));

    return { group, standings };
  }

  async calculateGroupStandings(
    categoryId: string,
    groupId: string,
    userId: string,
    role?: string
  ) {
    await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'RESULTS'
    );
    return this.getGroupStandings(categoryId, groupId);
  }

  async getGroupWinners(categoryId: string, groupId: string) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    if (!category) throw new NotFoundException('Category not found');

    const { standings } = await this.getGroupStandings(categoryId, groupId);
    const winnersCount = category.winnersPerGroup || 2;

    return standings.slice(0, winnersCount);
  }

  async getStandings(categoryId: string) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
      include: {
        groups: { orderBy: { groupNumber: 'asc' } },
      },
    });
    if (!category) throw new NotFoundException('Category not found');

    const results = await Promise.all(
      category.groups.map((group) =>
        this.getGroupStandings(categoryId, group.id)
      )
    );

    return results;
  }
}
