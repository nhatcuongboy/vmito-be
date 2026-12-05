import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CategoryType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateCategoryRegistrationDto } from '../dto/create-category-registration.dto';
import { ConvertLegacyRegistrationDto } from '../../tournaments/dto/tournament-pair.dto';
import { MATCH_SCORING_INCLUDE } from '../scoring/match-include';
import { REGISTRATION_ROSTER_INCLUDE } from '../category-includes';
import { CategoryAccessService } from './category-access.service';

/** Category registrations: listing, single/bulk create, delete, legacy → pair. */
@Injectable()
export class CategoryRegistrationsService {
  constructor(
    private prisma: PrismaService,
    private categoryAccess: CategoryAccessService
  ) {}

  async getRegistrations(categoryId: string) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    if (!category) throw new NotFoundException('Category not found');

    return this.prisma.categoryRegistration.findMany({
      where: { categoryId },
      include: REGISTRATION_ROSTER_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
  }

  async getRegistration(categoryId: string, registrationId: string) {
    const registration = await this.prisma.categoryRegistration.findUnique({
      where: { id: registrationId },
      include: {
        category: true,
        player: true,
        pair: {
          include: {
            members: {
              include: { player: true },
              orderBy: { position: 'asc' },
            },
          },
        },
      },
    });
    if (!registration || registration.categoryId !== categoryId) {
      throw new NotFoundException('Registration not found in this category');
    }
    return registration;
  }

  async getRegistrationMatches(categoryId: string, registrationId: string) {
    await this.getRegistration(categoryId, registrationId);
    return this.prisma.categoryMatch.findMany({
      where: {
        categoryId,
        participants: {
          some: { categoryRegistrationId: registrationId },
        },
      },
      include: MATCH_SCORING_INCLUDE,
      orderBy: { matchNumber: 'asc' },
    });
  }

  async createRegistration(
    categoryId: string,
    dto: CreateCategoryRegistrationDto,
    userId: string,
    role?: string
  ) {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );
    if (
      (category.registrationMode === 'TEAM' && !dto.tournamentPairId) ||
      (category.registrationMode === 'INDIVIDUAL' && !dto.tournamentPlayerId)
    ) {
      throw new BadRequestException(
        `Category requires a ${category.registrationMode.toLowerCase()} registration`
      );
    }
    if (dto.tournamentPairId) {
      const pair = await this.prisma.tournamentPair.findUnique({
        where: { id: dto.tournamentPairId },
      });
      if (!pair || pair.tournamentId !== category.tournamentId) {
        throw new BadRequestException(
          'Pair must belong to the category tournament'
        );
      }
    }
    if (dto.tournamentPlayerId) {
      const player = await this.prisma.tournamentPlayer.findUnique({
        where: { id: dto.tournamentPlayerId },
      });
      if (!player || player.tournamentId !== category.tournamentId) {
        throw new BadRequestException(
          'Player must belong to the category tournament'
        );
      }
    }

    // Check for duplicate registration
    const existing = await this.prisma.categoryRegistration.findFirst({
      where: {
        categoryId,
        ...(dto.tournamentPlayerId
          ? { tournamentPlayerId: dto.tournamentPlayerId }
          : { tournamentPairId: dto.tournamentPairId }),
      },
    });
    if (existing) {
      throw new BadRequestException(
        'This player/pair is already registered in this category'
      );
    }

    return this.prisma.categoryRegistration.create({
      data: {
        categoryId,
        tournamentPlayerId: dto.tournamentPlayerId,
        tournamentPairId: dto.tournamentPairId,
      },
      include: REGISTRATION_ROSTER_INCLUDE,
    });
  }

  /**
   * Create many registrations in one request. For TEAM categories each name
   * becomes a new (empty-roster) pair; for INDIVIDUAL categories each name
   * becomes a new player. Pairs/players and their registrations are created in
   * a single transaction so the client makes one round-trip instead of two
   * calls per row (avoids hammering the API with N parallel requests).
   */
  async bulkCreateRegistrations(
    categoryId: string,
    input: { names?: string[]; tournamentPlayerIds?: string[] },
    userId: string,
    role?: string
  ) {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );

    const cleaned = (input.names ?? [])
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    const requestedPlayerIds = Array.from(
      new Set((input.tournamentPlayerIds ?? []).filter((id) => id?.length > 0))
    );

    if (cleaned.length === 0 && requestedPlayerIds.length === 0) {
      throw new BadRequestException(
        'At least one name or player must be provided'
      );
    }

    const isTeam = category.registrationMode === 'TEAM';

    if (requestedPlayerIds.length > 0 && isTeam) {
      throw new BadRequestException(
        'Existing players can only be registered in individual categories'
      );
    }

    // Validate that the selected players belong to this tournament and skip the
    // ones that are already registered in this category.
    let newPlayerIds: string[] = [];
    if (requestedPlayerIds.length > 0) {
      const players = await this.prisma.tournamentPlayer.findMany({
        where: {
          id: { in: requestedPlayerIds },
          tournamentId: category.tournamentId,
        },
        select: { id: true },
      });
      if (players.length !== requestedPlayerIds.length) {
        throw new BadRequestException(
          'All selected players must belong to this tournament'
        );
      }

      const alreadyRegistered = await this.prisma.categoryRegistration.findMany(
        {
          where: {
            categoryId,
            tournamentPlayerId: { in: requestedPlayerIds },
          },
          select: { tournamentPlayerId: true },
        }
      );
      const registeredIds = new Set(
        alreadyRegistered
          .map((reg) => reg.tournamentPlayerId)
          .filter((id): id is string => Boolean(id))
      );
      newPlayerIds = requestedPlayerIds.filter((id) => !registeredIds.has(id));
    }

    const registrationInclude = REGISTRATION_ROSTER_INCLUDE;

    return this.prisma.$transaction(
      async (tx) => {
        const created: Prisma.CategoryRegistrationGetPayload<{
          include: typeof registrationInclude;
        }>[] = [];
        for (const name of cleaned) {
          if (isTeam) {
            const pair = await tx.tournamentPair.create({
              data: {
                tournamentId: category.tournamentId,
                name,
                type: category.type,
              },
            });
            created.push(
              await tx.categoryRegistration.create({
                data: { categoryId, tournamentPairId: pair.id },
                include: registrationInclude,
              })
            );
          } else {
            const player = await tx.tournamentPlayer.create({
              data: { tournamentId: category.tournamentId, name },
            });
            created.push(
              await tx.categoryRegistration.create({
                data: { categoryId, tournamentPlayerId: player.id },
                include: registrationInclude,
              })
            );
          }
        }
        for (const playerId of newPlayerIds) {
          created.push(
            await tx.categoryRegistration.create({
              data: { categoryId, tournamentPlayerId: playerId },
              include: registrationInclude,
            })
          );
        }
        return created;
      },
      { timeout: 60000, maxWait: 10000 }
    );
  }

  async deleteRegistration(
    categoryId: string,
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

    const registration = await this.prisma.categoryRegistration.findUnique({
      where: { id: registrationId },
    });
    if (!registration || registration.categoryId !== categoryId) {
      throw new NotFoundException('Registration not found in this category');
    }

    // Remove group assignments first
    await this.prisma.categoryGroupRegistration.deleteMany({
      where: { categoryRegistrationId: registrationId },
    });

    await this.prisma.categoryRegistration.delete({
      where: { id: registrationId },
    });
    return { message: 'Registration removed successfully' };
  }

  async convertLegacyRegistrationToPair(
    categoryId: string,
    registrationId: string,
    dto: ConvertLegacyRegistrationDto,
    userId: string,
    role?: string
  ) {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );
    if (category.registrationMode !== 'TEAM') {
      throw new BadRequestException('Only team registrations can be converted');
    }
    const registration = await this.prisma.categoryRegistration.findUnique({
      where: { id: registrationId },
    });
    if (!registration || registration.categoryId !== categoryId) {
      throw new NotFoundException('Registration not found in this category');
    }
    if (registration.tournamentPairId) {
      throw new BadRequestException('Registration is already linked to a pair');
    }
    const players = await this.prisma.tournamentPlayer.findMany({
      where: {
        id: { in: dto.playerIds },
        tournamentId: category.tournamentId,
      },
    });
    if (players.length !== dto.playerIds.length) {
      throw new BadRequestException(
        'All pair members must belong to this tournament'
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const pair = await tx.tournamentPair.create({
        data: {
          tournamentId: category.tournamentId,
          name: dto.name,
          type: (dto.type ?? category.type) as CategoryType,
          notes: dto.notes,
          members: {
            create: dto.playerIds.map((playerId, index) => ({
              playerId,
              position: index + 1,
            })),
          },
        },
      });
      const updated = await tx.categoryRegistration.update({
        where: { id: registrationId },
        data: { tournamentPlayerId: null, tournamentPairId: pair.id },
        include: REGISTRATION_ROSTER_INCLUDE,
      });
      if (registration.tournamentPlayerId) {
        const references = await tx.categoryRegistration.count({
          where: { tournamentPlayerId: registration.tournamentPlayerId },
        });
        if (references === 0) {
          await tx.tournamentPlayer.delete({
            where: { id: registration.tournamentPlayerId },
          });
        }
      }
      return updated;
    });
  }
}
