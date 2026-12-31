import { BadRequestException, Injectable } from '@nestjs/common';
import {
  Prisma,
  TournamentRegistrationRequest,
  TournamentRegistrationStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  REQUEST_INCLUDE,
  waitingSoloWhere,
  withMembersOne,
} from './registration.queries';
import { TournamentRegistrationNotifier } from './tournament-registration.notifier';

/** Lets an approved solo player leave while still waiting for a partner. */
@Injectable()
export class SoloWithdrawalService {
  constructor(
    private prisma: PrismaService,
    private notifier: TournamentRegistrationNotifier
  ) {}

  async withdraw(request: TournamentRegistrationRequest) {
    const cancelled = await this.prisma.$transaction(async (tx) => {
      // Same lock as applying a pair draw, so nobody is paired while leaving.
      await tx.$queryRaw`SELECT id FROM categories WHERE id = ${request.categoryId} FOR UPDATE`;
      const { count } = await tx.tournamentRegistrationRequest.updateMany({
        where: { ...waitingSoloWhere(request.categoryId), id: request.id },
        data: {
          status: TournamentRegistrationStatus.CANCELLED,
          tournamentPlayerId: null,
        },
      });
      if (count === 0) {
        throw new BadRequestException(
          'You already have a partner. Contact the organizer to withdraw'
        );
      }
      await this.removeUnusedPlayer(tx, request);
      return tx.tournamentRegistrationRequest.findUniqueOrThrow({
        where: { id: request.id },
        include: {
          ...REQUEST_INCLUDE,
          tournament: { select: { name: true, hostId: true } },
        },
      });
    });

    const { tournament, ...result } = cancelled;
    await this.notifier.withdrawn(
      {
        requestId: result.id,
        tournamentId: result.tournamentId,
        tournamentName: tournament.name,
        categoryName: result.category.name,
        requesterId: result.userId,
        requesterName: result.user.name,
        partnerUserIds: [],
      },
      tournament.hostId
    );
    return withMembersOne(this.prisma, result);
  }

  /**
   * Takes the player off the roster, so a later draw cannot pick someone who
   * left. Only a player this request's approval created and nothing else uses:
   * one the organizer had already added stays.
   */
  private async removeUnusedPlayer(
    tx: Prisma.TransactionClient,
    request: TournamentRegistrationRequest
  ) {
    if (!request.tournamentPlayerId) return;
    const unused = await tx.tournamentPlayer.findFirst({
      where: {
        id: request.tournamentPlayerId,
        userId: request.userId,
        createdAt: { gte: request.createdAt },
        registrations: { none: {} },
        pairMembers: { none: { pair: { registrations: { some: {} } } } },
        soloRequests: { none: {} },
      },
      select: { id: true },
    });
    if (!unused) return;
    // Deleting a team keeps its pair row; without this it would be left with
    // one member.
    await tx.tournamentPair.deleteMany({
      where: { members: { some: { playerId: unused.id } } },
    });
    await tx.tournamentPlayer.delete({ where: { id: unused.id } });
  }
}
