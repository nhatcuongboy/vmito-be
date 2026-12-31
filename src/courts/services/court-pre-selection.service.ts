import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  forwardRef,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PreSelectDto } from '../dto/pre-select.dto';
import { Prisma } from '@prisma/client';
import {
  assertNotBookedElsewhere,
  parsePreSelectedPlayerIds,
  promotePendingPreSelections,
} from '../court-pre-selection.helper';
import { SessionsGateway } from '../../sessions/sessions.gateway';
import { CourtCallsService } from './court-calls.service';
import { PreSelectedPlayerInfo } from '../court.types';

/** Queueing the next players for a court while it is still busy. */
@Injectable()
export class CourtPreSelectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly calls: CourtCallsService,
    @Inject(forwardRef(() => SessionsGateway))
    private readonly sessionsGateway: SessionsGateway
  ) {}

  async preSelect(id: string, preSelectDto: PreSelectDto) {
    const { playersWithPosition } = preSelectDto;

    const expectedCount =
      playersWithPosition && playersWithPosition.length === 2 ? 2 : 4;

    if (
      !playersWithPosition ||
      !Array.isArray(playersWithPosition) ||
      (playersWithPosition.length !== 2 && playersWithPosition.length !== 4)
    ) {
      throw new BadRequestException(
        'Must provide exactly 2 players (singles) or 4 players (doubles) with positions'
      );
    }

    for (const player of playersWithPosition) {
      if (
        !player.playerId ||
        typeof player.position !== 'number' ||
        player.position < 0 ||
        player.position > 3
      ) {
        throw new BadRequestException(
          'Each player must have playerId and position (0-3)'
        );
      }
    }

    const court = await this.prisma.court.findUnique({
      where: { id },
      include: {
        currentMatch: true,
        session: true,
      },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    // An EMPTY court holding a lineup that is still waiting on busy players
    // can have that lineup replaced too; otherwise the host could only cancel
    // it and rebuild it from scratch.
    const isInUse = court.status === 'IN_USE' && !!court.currentMatch;
    const isParked =
      court.status === 'EMPTY' &&
      !court.currentMatchId &&
      parsePreSelectedPlayerIds(court.preSelectedPlayers).length > 0;
    if (!isInUse && !isParked) {
      throw new BadRequestException(
        'Can only pre-select for courts that are currently in use'
      );
    }

    const playerIds = playersWithPosition.map((p) => p.playerId);
    const players = await this.prisma.player.findMany({
      where: {
        id: { in: playerIds },
        sessionId: court.sessionId,
        registrationStatus: 'APPROVED',
        // Players still on a court may be booked for the next match; they only
        // move once everyone in the lineup is free (see
        // promotePendingPreSelections).
        status: { in: ['WAITING', 'PLAYING', 'READY'] },
      },
    });

    if (players.length !== expectedCount) {
      throw new BadRequestException(
        'All selected players must exist and be waiting or on a court'
      );
    }

    await assertNotBookedElsewhere(this.prisma, court.sessionId, id, players);

    const updatedCourt = await this.prisma.court.update({
      where: { id },
      data: {
        preSelectedPlayers: playersWithPosition.map((p) => ({
          playerId: p.playerId,
          position: p.position,
        })),
        updatedAt: new Date(),
      },
      include: {
        currentPlayers: {
          select: {
            id: true,
            playerNumber: true,
            name: true,
            gender: true,
            level: true,
            levelDescription: true,
            status: true,
            currentCourtId: true,
            courtPosition: true,
            updatedAt: true,
          },
          orderBy: {
            courtPosition: 'asc',
          },
        },
        currentMatch: {
          include: {
            players: {
              select: {
                playerId: true,
                position: true,
              },
              orderBy: {
                position: 'asc',
              },
            },
          },
        },
      },
    });

    this.sessionsGateway.markSessionChanged(court.sessionId);
    if (isInUse) return updatedCourt;

    // The replacement may already be fully free, in which case the court fills
    // right away instead of waiting for the next match to end.
    const promoted = await this.prisma.$transaction((tx) =>
      promotePendingPreSelections(tx, court.sessionId)
    );
    await this.calls.announcePromotedPreSelections(
      court.sessionId,
      court.session.hostId,
      court.session.name,
      promoted
    );
    return this.prisma.court.findUniqueOrThrow({
      where: { id },
      include: { currentPlayers: true, currentMatch: true },
    });
  }

  async cancelPreSelect(id: string) {
    const court = await this.prisma.court.findUnique({
      where: { id },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    const updatedCourt = await this.prisma.court.update({
      where: { id },
      data: {
        preSelectedPlayers: Prisma.DbNull,
        updatedAt: new Date(),
      },
      include: {
        currentPlayers: true,
        currentMatch: true,
      },
    });

    this.sessionsGateway.markSessionChanged(court.sessionId);
    return updatedCourt;
  }

  async getPreSelect(id: string) {
    const court = await this.prisma.court.findUnique({
      where: { id },
      select: {
        id: true,
        preSelectedPlayers: true,
      },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    let preSelectedPlayersInfo: PreSelectedPlayerInfo[] | null = null;
    if (court.preSelectedPlayers && Array.isArray(court.preSelectedPlayers)) {
      const preSelectedArray = court.preSelectedPlayers as unknown as {
        playerId: string;
        position: number;
      }[];
      const playerIds = preSelectedArray.map((p) => p.playerId);
      const players = await this.prisma.player.findMany({
        where: {
          id: { in: playerIds },
        },
        select: {
          id: true,
          playerNumber: true,
          name: true,
          gender: true,
          level: true,
          levelDescription: true,
          status: true,
          currentWaitTime: true,
          totalWaitTime: true,
          matchesPlayed: true,
        },
      });

      preSelectedPlayersInfo = preSelectedArray.map((p) => ({
        ...p,
        player: players.find((player) => player.id === p.playerId),
      }));
    }

    return {
      courtId: court.id,
      preSelectedPlayers: preSelectedPlayersInfo,
    };
  }
}
