import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  SelectPlayersDto,
  PlayerWithPosition,
} from '../dto/select-players.dto';
import { Prisma } from '@prisma/client';
import {
  SessionsGateway,
  SessionEventType,
} from '../../sessions/sessions.gateway';
import {
  assertNotBookedElsewhere,
  promotePendingPreSelections,
} from '../court-pre-selection.helper';
import { CourtCallsService } from './court-calls.service';

/** Putting players on a court and taking them off again. */
@Injectable()
export class CourtSelectionService {
  private readonly logger = new Logger(CourtSelectionService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => SessionsGateway))
    private readonly sessionsGateway: SessionsGateway,
    private readonly calls: CourtCallsService
  ) {}

  async selectPlayers(id: string, selectPlayersDto: SelectPlayersDto) {
    const { playerIds, players: playersWithPosition } = selectPlayersDto;

    // Support both old format (playerIds only) and new format (players with position)
    let finalPlayerIds: string[];
    let positionInfo: PlayerWithPosition[] | null = null;

    if (playersWithPosition && Array.isArray(playersWithPosition)) {
      finalPlayerIds = playersWithPosition.map((p) => p.playerId);
      positionInfo = playersWithPosition;
    } else if (playerIds && Array.isArray(playerIds)) {
      finalPlayerIds = playerIds;
    } else {
      throw new BadRequestException(
        'Either playerIds or players with position must be provided'
      );
    }

    // Validate court exists
    const court = await this.prisma.court.findUnique({
      where: { id },
      include: {
        session: true,
        currentPlayers: true,
      },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    // Validate session is in progress
    if (court.session.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Cannot select players for a session that is not in progress'
      );
    }

    // Validate court is empty
    if (court.status === 'IN_USE') {
      throw new BadRequestException('Court is already in use');
    }

    // Validate 2 (singles) or 4 (doubles) player IDs
    if (
      !Array.isArray(finalPlayerIds) ||
      (finalPlayerIds.length !== 2 && finalPlayerIds.length !== 4)
    ) {
      throw new BadRequestException(
        'Either 2 players (singles) or 4 players (doubles) must be selected'
      );
    }

    // If position info is provided, validate positions
    if (positionInfo) {
      const positions = positionInfo.map((p) => p.position);
      const expectedPositions =
        finalPlayerIds.length === 2 ? [0, 1] : [0, 1, 2, 3];
      if (!expectedPositions.every((pos) => positions.includes(pos))) {
        throw new BadRequestException(
          `Position info must include positions ${expectedPositions.join(', ')}`
        );
      }
    }

    // Validate all players exist and are in waiting state
    const validPlayers = await this.prisma.player.findMany({
      where: {
        id: { in: finalPlayerIds },
        sessionId: court.sessionId,
        registrationStatus: 'APPROVED',
      },
    });

    if (validPlayers.length !== finalPlayerIds.length) {
      throw new NotFoundException('One or more selected players do not exist');
    }

    const nonWaitingPlayers = validPlayers.filter(
      (player) => player.status !== 'WAITING'
    );
    if (nonWaitingPlayers.length > 0) {
      throw new BadRequestException(
        `Players ${nonWaitingPlayers.map((p) => p.playerNumber).join(', ')} are not in waiting state`
      );
    }

    // Pre-selected players are still WAITING, so the status check above does
    // not catch them.
    await assertNotBookedElsewhere(
      this.prisma,
      court.sessionId,
      id,
      validPlayers
    );

    // All validations passed, prepare for transaction
    const result = await this.prisma.$transaction(
      async (tx) => {
        // Host and co-hosts can pick the same player at once: the checks above
        // ran outside this transaction, so claim the players atomically.
        const claimed = await tx.player.updateMany({
          where: { id: { in: finalPlayerIds }, status: 'WAITING' },
          data: { status: 'READY' },
        });
        if (claimed.count !== finalPlayerIds.length) {
          throw new ConflictException(
            'One or more players have just been assigned to another court'
          );
        }

        if (positionInfo) {
          const sortedPositionInfo = positionInfo.sort(
            (a, b) => a.position - b.position
          );

          for (let i = 0; i < sortedPositionInfo.length; i++) {
            const { playerId, position } = sortedPositionInfo[i];
            await tx.player.update({
              where: { id: playerId },
              data: {
                status: 'READY',
                currentCourtId: id,
                courtPosition: position,
              },
            });
          }
        } else {
          const playerUpdatePromises = finalPlayerIds.map(
            async (playerId: string, index: number) => {
              return tx.player.update({
                where: { id: playerId },
                data: {
                  status: 'READY',
                  currentCourtId: id,
                  courtPosition: index,
                },
              });
            }
          );
          await Promise.all(playerUpdatePromises);
        }

        const updatedCourt = await tx.court.update({
          where: { id },
          data: {
            status: 'READY',
            // A lineup parked on this court is replaced by the host's pick.
            preSelectedPlayers: Prisma.DbNull,
          },
          include: {
            currentPlayers: true,
          },
        });

        return updatedCourt;
      },
      {
        maxWait: 10000,
        timeout: 15000,
      }
    );

    await this.calls.announcePlayersSelected(
      {
        id,
        sessionId: court.sessionId,
        hostId: court.session.hostId,
        sessionName: court.session.name,
        courtName: result.courtName,
        courtNumber: result.courtNumber,
      },
      finalPlayerIds
    );

    return result;
  }

  async deselectPlayers(id: string) {
    const court = await this.prisma.court.findUnique({
      where: { id },
      include: {
        session: true,
        currentPlayers: true,
      },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    if (court.session.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Cannot deselect players for a session that is not in progress'
      );
    }

    if (court.status !== 'READY') {
      throw new BadRequestException(
        'Can only deselect players from a court in READY state'
      );
    }

    if (!court.currentPlayers || court.currentPlayers.length === 0) {
      throw new BadRequestException(
        'No players are currently assigned to this court'
      );
    }

    // Extract player IDs before transaction for event emission
    const playersToDeselect = court.currentPlayers.map((player) => player.id);

    const { updatedCourt: result, promoted } = await this.prisma.$transaction(
      async (tx) => {
        const playerUpdatePromises = playersToDeselect.map(async (playerId) => {
          return tx.player.update({
            where: { id: playerId },
            data: {
              status: 'WAITING',
              currentCourtId: null,
              courtPosition: null,
              waitingSince: new Date(), // Reset waitingSince when player returns to waiting
            },
          });
        });

        await Promise.all(playerUpdatePromises);

        const updatedCourt = await tx.court.update({
          where: { id },
          data: {
            status: 'EMPTY',
          },
          include: {
            currentPlayers: true,
          },
        });

        // The freed players may be the last ones a parked lineup was waiting
        // for.
        const promoted = await promotePendingPreSelections(tx, court.sessionId);

        return { updatedCourt, promoted };
      },
      {
        maxWait: 10000,
        timeout: 15000,
      }
    );

    // Emit realtime event with playerIds so clients can filter relevant notifications
    this.sessionsGateway.notifyEvent(
      court.sessionId,
      SessionEventType.PLAYERS_DESELECTED,
      { courtId: id, playerIds: playersToDeselect }
    );

    // Best-effort: the court is already empty, so a failed notice must not
    // fail the deselect.
    try {
      await this.calls.cancelCourtCall(
        {
          id,
          sessionId: court.sessionId,
          hostId: court.session.hostId,
          sessionName: court.session.name,
          courtName: court.courtName,
          courtNumber: court.courtNumber,
        },
        playersToDeselect
      );
    } catch (error) {
      this.logger.error(`Failed to cancel court call for court ${id}`, error);
    }

    await this.calls.announcePromotedPreSelections(
      court.sessionId,
      court.session.hostId,
      court.session.name,
      promoted
    );

    return result;
  }
}
