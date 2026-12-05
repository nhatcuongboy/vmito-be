import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { EndMatchDto } from '../dto/end-match.dto';
import {
  SessionsGateway,
  SessionEventType,
} from '../../sessions/sessions.gateway';
import { PointsService } from '../../points/points.service';
import { RankedMatchService } from '../../points/ranked/ranked-match.service';
import { promotePendingPreSelections } from '../court-pre-selection.helper';
import { CourtCallsService } from './court-calls.service';

/** Starting and ending the match on a court, and reading the current one. */
@Injectable()
export class CourtMatchService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => SessionsGateway))
    private readonly sessionsGateway: SessionsGateway,
    private readonly pointsService: PointsService,
    private readonly rankedMatches: RankedMatchService,
    private readonly calls: CourtCallsService
  ) {}

  async startMatch(id: string) {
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

    if (
      court.currentPlayers.length !== 2 &&
      court.currentPlayers.length !== 4
    ) {
      throw new BadRequestException(
        'Court must have 2 players (singles) or 4 players (doubles) to start a match'
      );
    }

    if (court.session.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Cannot start a match for a session that is not in progress'
      );
    }

    if (court.currentMatchId) {
      throw new BadRequestException('Court already has an active match');
    }

    const result = await this.prisma.$transaction(
      async (tx) => {
        // Two managers can press start together, and the check above ran
        // outside this transaction: the row lock lets exactly one through.
        const claimed = await tx.court.updateMany({
          where: { id, currentMatchId: null },
          data: { status: 'IN_USE' },
        });
        if (!claimed.count) {
          throw new ConflictException('Court already has an active match');
        }

        const currentTime = new Date();
        const isExtra = court.session.endTime
          ? currentTime > court.session.endTime
          : false;

        const match = await tx.match.create({
          data: {
            sessionId: court.sessionId,
            courtId: id,
            status: 'IN_PROGRESS',
            startTime: currentTime,
            isExtra: isExtra,
          },
        });

        const playerUpdatePromises = court.currentPlayers.map(
          async (player, i) => {
            await tx.matchPlayer.create({
              data: {
                matchId: match.id,
                playerId: player.id,
                position: player.courtPosition ?? i,
              },
            });

            // Calculate wait time from waitingSince and accumulate to totalWaitTime
            const waitTimeMinutes = player.waitingSince
              ? Math.floor(
                  (Date.now() - new Date(player.waitingSince).getTime()) / 60000
                )
              : 0;

            return tx.player.update({
              where: { id: player.id },
              data: {
                matchesPlayed: {
                  increment: 1,
                },
                status: 'PLAYING',
                currentWaitTime: 0,
                waitingSince: null, // Clear waitingSince when starting match
                totalWaitTime: {
                  increment: waitTimeMinutes,
                },
              },
            });
          }
        );

        await Promise.all(playerUpdatePromises);

        const updatedCourt = await tx.court.update({
          where: { id },
          data: { currentMatchId: match.id },
          include: {
            currentPlayers: true,
            currentMatch: true,
          },
        });

        return {
          court: updatedCourt,
          match,
        };
      },
      {
        maxWait: 10000,
        timeout: 15000,
      }
    );

    // Emit realtime event
    this.sessionsGateway.notifyEvent(
      court.sessionId,
      SessionEventType.MATCH_STARTED,
      { courtId: id, matchId: result.match.id }
    );

    return result;
  }

  async endMatch(id: string, endMatchDto?: EndMatchDto, actorUserId?: string) {
    const court = await this.prisma.court.findUnique({
      where: { id },
      include: {
        session: true,
        currentPlayers: true,
        currentMatch: true,
      },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    if (!court.currentMatchId || !court.currentMatch) {
      throw new BadRequestException('Court does not have an active match');
    }

    if (court.session.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Cannot end a match for a session that is not in progress'
      );
    }

    // Parse score and winnerIds
    let score: string | undefined;
    let winnerIds: string | undefined;
    if (endMatchDto) {
      if (endMatchDto.score !== undefined) {
        score =
          typeof endMatchDto.score === 'object'
            ? JSON.stringify(endMatchDto.score)
            : String(endMatchDto.score);
      }
      if (endMatchDto.winnerIds !== undefined) {
        winnerIds = Array.isArray(endMatchDto.winnerIds)
          ? JSON.stringify(endMatchDto.winnerIds)
          : endMatchDto.winnerIds;
      }
    }

    const { promoted, ...result } = await this.prisma.$transaction(
      async (tx) => {
        // Free the court first: the parked lineups below (this court's own
        // and other courts') are only promoted once everyone in them is free.
        // Conditional because a second manager ending the same match would
        // otherwise overwrite the score and re-queue the players.
        const claimed = await tx.court.updateMany({
          where: { id, currentMatchId: court.currentMatchId },
          data: { status: 'EMPTY', currentMatchId: null },
        });
        if (!claimed.count) {
          throw new ConflictException('This match has already ended');
        }

        const match = await tx.match.update({
          where: { id: court.currentMatchId! },
          data: {
            status: 'FINISHED',
            endTime: new Date(),
            ...(score !== undefined ? { score } : {}),
            ...(winnerIds !== undefined ? { winnerIds } : {}),
            ...(endMatchDto?.isDraw !== undefined
              ? { isDraw: endMatchDto.isDraw }
              : {}),
            ...(endMatchDto?.notes !== undefined
              ? { notes: endMatchDto.notes }
              : {}),
            ...(endMatchDto?.shuttlecockCount !== undefined
              ? { shuttlecockCount: endMatchDto.shuttlecockCount }
              : {}),
          },
        });

        const playerUpdatePromises = court.currentPlayers.map(
          async (player) => {
            return tx.player.update({
              where: { id: player.id },
              data: {
                status: 'WAITING',
                currentCourtId: null,
                currentWaitTime: 0,
                waitingSince: new Date(), // Set waitingSince when player returns to waiting after match
              },
            });
          }
        );

        await Promise.all(playerUpdatePromises);

        const promoted = await promotePendingPreSelections(tx, court.sessionId);

        const updatedCourt = await tx.court.findUniqueOrThrow({
          where: { id },
          include: {
            currentPlayers: true,
          },
        });

        return {
          court: updatedCourt,
          match,
          promoted,
          players: court.currentPlayers,
        };
      },
      {
        maxWait: 10000,
        timeout: 15000,
      }
    );

    // Emit realtime event
    this.sessionsGateway.notifyEvent(
      court.sessionId,
      SessionEventType.MATCH_ENDED,
      { courtId: id, matchId: result.match.id }
    );

    // Courts refilled from a parked next-match list (this one, or another
    // whose last busy player just finished): those players are up next.
    await this.calls.announcePromotedPreSelections(
      court.sessionId,
      court.session.hostId,
      court.session.name,
      promoted
    );

    // Ranking points are best-effort and never block ending a match.
    void this.pointsService.awardSessionMatch(result.match.id);
    // Verified ranking (separate honor board; disputes/admin review later).
    void this.rankedMatches.onMatchEnded(result.match.id, actorUserId);

    return result;
  }

  async getCurrentMatch(id: string) {
    const court = await this.prisma.court.findUnique({
      where: { id },
      include: {
        session: true,
      },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    if (!court.currentMatchId) {
      return null;
    }

    const match = await this.prisma.match.findUnique({
      where: { id: court.currentMatchId },
      include: {
        players: {
          include: {
            player: {
              select: {
                id: true,
                playerNumber: true,
                name: true,
                gender: true,
                level: true,
              },
            },
          },
        },
      },
    });

    if (!match) {
      throw new NotFoundException('Match not found');
    }

    const durationMinutes = Math.floor(
      (Date.now() - match.startTime.getTime()) / (1000 * 60)
    );

    return {
      ...match,
      durationMinutes,
    };
  }
}
