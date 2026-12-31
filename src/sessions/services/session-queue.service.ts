import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionAccessService } from '../../common/session-access/session-access.service';
import {
  hideOtherPlayerContacts,
  type IPlayerViewer,
} from '../../common/utils/player-code.utils';
import { liveWaitTime } from '../../common/wait-time.utils';
import { SessionsGateway } from '../sessions.gateway';

/** Waiting queue and court auto-assignment for a running session. */
@Injectable()
export class SessionQueueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionsGateway: SessionsGateway,
    private readonly sessionAccess: SessionAccessService
  ) {}

  async autoAssign(id: string) {
    // Check if session exists and is in progress
    const session = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    if (session.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Cannot auto-assign players for a session that is not in progress'
      );
    }

    // Get empty courts
    const emptyCourts = await this.prisma.court.findMany({
      where: {
        sessionId: id,
        status: 'EMPTY',
      },
      orderBy: {
        courtNumber: 'asc',
      },
    });

    if (emptyCourts.length === 0) {
      throw new BadRequestException('No empty courts available');
    }

    // Get waiting players ordered by wait time (longest wait first)
    const waitingPlayers = await this.prisma.player.findMany({
      where: {
        sessionId: id,
        status: 'WAITING',
        // A request still awaiting approval is WAITING too.
        registrationStatus: 'APPROVED',
      },
      orderBy: {
        waitingSince: 'asc',
      },
    });

    // Check if we have enough players for at least one court
    if (waitingPlayers.length < 4) {
      throw new BadRequestException(
        'Not enough waiting players to start a match'
      );
    }

    // Calculate how many courts we can fill
    const courtsToFill = Math.min(
      emptyCourts.length,
      Math.floor(waitingPlayers.length / 4)
    );

    if (courtsToFill === 0) {
      throw new BadRequestException('Not enough players to fill any courts');
    }

    // Create matches for each court we can fill
    const createdMatches: Awaited<
      ReturnType<typeof this.prisma.match.create>
    >[] = [];

    for (let i = 0; i < courtsToFill; i++) {
      const court = emptyCourts[i];
      const players = waitingPlayers.slice(i * 4, i * 4 + 4);
      const playerIds = players.map((p) => p.id);

      // Create match in a transaction
      const assignment = this.prisma.$transaction(
        async (tx) => {
          // The lists above were read outside this transaction, and another
          // manager can assign at the same time: claim the players, then the
          // court (same order as selectPlayers), or leave both untouched.
          const claimedPlayers = await tx.player.updateMany({
            where: {
              id: { in: playerIds },
              status: 'WAITING',
              registrationStatus: 'APPROVED',
            },
            data: { status: 'PLAYING' },
          });
          if (claimedPlayers.count !== playerIds.length) {
            throw new ConflictException('Players have just been assigned');
          }
          const claimedCourt = await tx.court.updateMany({
            where: { id: court.id, status: 'EMPTY', currentMatchId: null },
            data: { status: 'IN_USE' },
          });
          if (!claimedCourt.count) {
            throw new ConflictException('Court has just been taken');
          }

          // 1. Create a new match
          const newMatch = await tx.match.create({
            data: {
              sessionId: id,
              courtId: court.id,
              status: 'IN_PROGRESS',
              startTime: new Date(),
            },
          });

          // 2. Create match players (positions 0-3)
          const matchPlayerPromises = playerIds.map((playerId, index) => {
            return tx.matchPlayer.create({
              data: {
                matchId: newMatch.id,
                playerId: playerId,
                position: index,
              },
            });
          });

          await Promise.all(matchPlayerPromises);

          // 3. Put the match on the claimed court
          await tx.court.update({
            where: { id: court.id },
            data: { currentMatchId: newMatch.id },
          });

          // 4. Update player statuses. Per-player, not updateMany:
          // totalWaitTime's increment differs per player, and waitingSince
          // must be cleared so a later wait doesn't inherit this stint's
          // start time (mirrors courts.service.ts's own match-start).
          const playerUpdatePromises = players.map((player) => {
            const waitTimeMinutes = player.waitingSince
              ? Math.floor(
                  (Date.now() - new Date(player.waitingSince).getTime()) / 60000
                )
              : 0;

            return tx.player.update({
              where: { id: player.id },
              data: {
                status: 'PLAYING',
                currentCourtId: court.id,
                currentWaitTime: 0,
                waitingSince: null,
                totalWaitTime: { increment: waitTimeMinutes },
              },
            });
          });

          await Promise.all(playerUpdatePromises);

          return newMatch;
        },
        {
          maxWait: 10000,
          timeout: 15000,
        }
      );
      const result = await assignment.catch((error: unknown) => {
        // Someone else took this court or these players; the rest may be free.
        if (error instanceof ConflictException) return null;
        throw error;
      });

      if (result) createdMatches.push(result);
    }

    if (createdMatches.length === 0) {
      throw new ConflictException(
        'Courts or players have just been assigned by someone else'
      );
    }

    return {
      matchesCreated: createdMatches.length,
      matches: createdMatches,
    };
  }

  async getWaitingQueue(id: string) {
    // Validate session exists
    const session = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // Get waiting players sorted by wait time
    const waitingPlayers = await this.prisma.player.findMany({
      where: {
        sessionId: id,
        status: 'WAITING',
        confirmedByPlayer: true,
      },
      orderBy: [{ waitingSince: 'asc' }, { playerNumber: 'asc' }],
      select: {
        id: true,
        playerNumber: true,
        name: true,
        gender: true,
        level: true,
        currentWaitTime: true,
        totalWaitTime: true,
        matchesPlayed: true,
        waitingSince: true,
        user: {
          select: {
            image: true,
          },
        },
      },
    });

    return waitingPlayers.map((p) => ({
      ...p,
      currentWaitTime: liveWaitTime(p, session.status),
    }));
  }

  async updateWaitTimes(
    id: string,
    data: {
      minutesToAdd?: number;
      resetType?: 'current' | 'total' | 'both';
      playerIds?: string[];
    }
  ) {
    const { minutesToAdd = 1, resetType, playerIds } = data;

    // Validate session exists
    const session = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // Allow wait time updates for SCHEDULED, IN_PROGRESS sessions
    // Skip validation to allow updates even for FINISHED sessions for testing purposes
    // if (!['SCHEDULED', 'IN_PROGRESS'].includes(session.status)) {
    //   throw new BadRequestException('Session must be scheduled or in progress to update wait times');
    // }

    let result: { count: number };
    let updatedPlayers: Array<{
      id: string;
      playerNumber: number;
      name: string | null;
      gender: string | null;
      level: number | null;
      currentWaitTime: number;
      totalWaitTime: number;
      matchesPlayed: number;
    }>;

    // Handle reset functionality
    if (resetType && playerIds && Array.isArray(playerIds)) {
      if (resetType === 'total') {
        result = await this.prisma.player.updateMany({
          where: { sessionId: id, id: { in: playerIds } },
          data: { totalWaitTime: 0 },
        });
      } else {
        // The current wait is derived from `waitingSince` (see
        // wait-time.utils.ts), so zeroing the stored counter alone did
        // nothing — restarting the clock is the reset. Wait only accrues
        // while the session runs, so there is nothing to reset otherwise.
        if (session.status !== 'IN_PROGRESS') {
          throw new BadRequestException(
            'Wait times can only be reset while the session is in progress'
          );
        }
        const players = await this.prisma.player.findMany({
          where: { sessionId: id, id: { in: playerIds } },
          select: { id: true, waitingSince: true },
        });
        const now = new Date();
        // Per-player, not updateMany: the stint banked into totalWaitTime
        // differs per player. Banking it (rather than discarding it) keeps
        // the total honest — the player really did wait those minutes.
        await this.prisma.$transaction(
          players.map((player) => {
            const elapsed = player.waitingSince
              ? Math.floor(
                  (now.getTime() - player.waitingSince.getTime()) / 60000
                )
              : 0;
            return this.prisma.player.update({
              where: { id: player.id },
              data: {
                currentWaitTime: 0,
                // Only a running clock restarts; INACTIVE/PLAYING stay null.
                ...(player.waitingSince ? { waitingSince: now } : {}),
                totalWaitTime:
                  resetType === 'both' ? 0 : { increment: elapsed },
              },
            });
          })
        );
        result = { count: players.length };
      }

      const resetPlayers = await this.prisma.player.findMany({
        where: {
          sessionId: id,
          id: { in: playerIds },
        },
        orderBy: [{ waitingSince: 'asc' }, { playerNumber: 'asc' }],
      });
      updatedPlayers = resetPlayers.map((p) => ({
        ...p,
        currentWaitTime: liveWaitTime(p, session.status),
      }));
      this.sessionsGateway.notifySessionUpdate(id);
    } else {
      // Regular wait time update for all waiting players
      result = await this.prisma.player.updateMany({
        where: {
          sessionId: id,
          status: 'WAITING',
        },
        data: {
          currentWaitTime: {
            increment: minutesToAdd,
          },
          totalWaitTime: {
            increment: minutesToAdd,
          },
        },
      });

      // Get updated players for response
      updatedPlayers = await this.prisma.player.findMany({
        where: {
          sessionId: id,
          status: 'WAITING',
        },
        orderBy: [{ waitingSince: 'asc' }, { playerNumber: 'asc' }],
      });
    }

    return {
      updatedCount: result.count,
      players: updatedPlayers,
      minutesAdded: resetType ? 0 : minutesToAdd,
    };
  }

  async getWaitTimeStats(id: string, viewer?: IPlayerViewer) {
    // Validate session exists
    const session = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // Get wait time statistics
    const waitingPlayersRaw = await this.prisma.player.findMany({
      where: {
        sessionId: id,
        status: 'WAITING',
      },
      orderBy: [{ waitingSince: 'asc' }, { playerNumber: 'asc' }], // Oldest waitingSince first = longest wait
    });

    // Calculate currentWaitTime dynamically from waitingSince
    const waitingPlayers = waitingPlayersRaw.map((p) => ({
      ...p,
      currentWaitTime: liveWaitTime(p, session.status),
    }));

    // Sort by calculated wait time (descending)
    waitingPlayers.sort((a, b) => b.currentWaitTime - a.currentWaitTime);

    const playingPlayers = await this.prisma.player.findMany({
      where: {
        sessionId: id,
        status: 'PLAYING',
      },
      include: {
        currentCourt: {
          select: {
            courtNumber: true,
            courtName: true,
            currentMatch: {
              select: {
                startTime: true,
              },
            },
          },
        },
      },
    });

    const allPlayers = await this.prisma.player.findMany({
      where: { sessionId: id },
    });

    // Calculate statistics using dynamically computed wait times
    const stats = {
      totalPlayers: allPlayers.length,
      waitingPlayers: waitingPlayers.length,
      playingPlayers: playingPlayers.length,
      averageWaitTime:
        waitingPlayers.length > 0
          ? Math.round(
              waitingPlayers.reduce((sum, p) => sum + p.currentWaitTime, 0) /
                waitingPlayers.length
            )
          : 0,
      maxWaitTime:
        waitingPlayers.length > 0
          ? Math.max(...waitingPlayers.map((p) => p.currentWaitTime))
          : 0,
      minWaitTime:
        waitingPlayers.length > 0
          ? Math.min(...waitingPlayers.map((p) => p.currentWaitTime))
          : 0,
      totalWaitTime: allPlayers.reduce((sum, p) => sum + p.totalWaitTime, 0),
      averageTotalWaitTime:
        allPlayers.length > 0
          ? Math.round(
              allPlayers.reduce((sum, p) => sum + p.totalWaitTime, 0) /
                allPlayers.length
            )
          : 0,
    };

    const canManage = await this.sessionAccess.canViewAsHost(session, viewer);

    return {
      stats,
      waitingPlayers: hideOtherPlayerContacts(
        waitingPlayers,
        viewer,
        canManage
      ),
      playingPlayers: hideOtherPlayerContacts(
        playingPlayers,
        viewer,
        canManage
      ),
      lastUpdated: new Date().toISOString(),
    };
  }
}
