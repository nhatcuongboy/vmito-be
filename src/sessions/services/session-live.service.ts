import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionAccessService } from '../../common/session-access/session-access.service';
import {
  hideOtherPlayerContacts,
  type IPlayerViewer,
} from '../../common/utils/player-code.utils';

/** Read models for a running session: live status, players, courts and matches. */
@Injectable()
export class SessionLiveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionAccess: SessionAccessService
  ) {}

  async getStatus(id: string, viewer?: IPlayerViewer) {
    const session = await this.prisma.session.findUnique({
      where: { id },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        players: {
          include: {
            user: {
              select: {
                image: true,
              },
            },
            currentCourt: {
              select: {
                courtNumber: true,
                courtName: true,
                currentMatch: {
                  select: {
                    id: true,
                    startTime: true,
                    players: {
                      include: {
                        player: {
                          select: {
                            id: true,
                            playerNumber: true,
                            name: true,
                          },
                        },
                      },
                      orderBy: { position: 'asc' },
                    },
                  },
                },
              },
            },
          },
          orderBy: [
            { status: 'desc' },
            { waitingSince: 'asc' },
            { playerNumber: 'asc' },
          ],
        },
        courts: {
          include: {
            currentMatch: {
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
                  orderBy: { position: 'asc' },
                },
              },
            },
          },
          orderBy: { courtNumber: 'asc' },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // Calculate real-time statistics
    const stats = {
      totalPlayers: session.players.length,
      confirmedPlayers: session.players.filter((p) => p.confirmedByPlayer)
        .length,
      waitingPlayers: session.players.filter((p) => p.status === 'WAITING')
        .length,
      playingPlayers: session.players.filter((p) => p.status === 'PLAYING')
        .length,
      availableCourts: session.courts.filter((c) => c.status === 'EMPTY')
        .length,
      activeMatches: session.courts.filter((c) => c.currentMatch !== null)
        .length,
    };

    const canManage = await this.sessionAccess.canViewAsHost(session, viewer);

    return {
      session: {
        ...session,
        players: hideOtherPlayerContacts(session.players, viewer, canManage),
      },
      statistics: stats,
    };
  }

  async getPlayers(id: string, viewer?: IPlayerViewer) {
    const session = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    const players = await this.prisma.player.findMany({
      where: {
        sessionId: id,
      },
      include: {
        currentCourt: {
          select: {
            id: true,
            courtNumber: true,
            courtName: true,
          },
        },
        user: {
          select: {
            image: true,
          },
        },
        club: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
      },
      orderBy: {
        playerNumber: 'asc',
      },
    });

    return hideOtherPlayerContacts(
      players,
      viewer,
      await this.sessionAccess.canViewAsHost(session, viewer)
    );
  }

  async getCourts(id: string) {
    const session = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    return this.prisma.court.findMany({
      where: {
        sessionId: id,
      },
      orderBy: {
        courtNumber: 'asc',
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
            requireConfirmInfo: true,
          },
        },
        currentMatch: {
          select: {
            id: true,
            startTime: true,
            status: true,
          },
        },
      },
    });
  }

  async getMatches(
    id: string,
    filters?: { playerId?: string; courtId?: string }
  ) {
    const session = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // Build where clause with optional filters
    const whereClause: Record<string, unknown> = {
      sessionId: id,
    };

    if (filters?.courtId) {
      (whereClause as { courtId?: string }).courtId = filters.courtId;
    }

    if (filters?.playerId) {
      (whereClause as { players?: object }).players = {
        some: {
          playerId: filters.playerId,
        },
      };
    }

    const matches = await this.prisma.match.findMany({
      where: whereClause,
      include: {
        players: {
          include: {
            player: {
              select: {
                id: true,
                playerNumber: true,
                name: true,
                courtPosition: true,
              },
            },
          },
          orderBy: {
            position: 'asc',
          },
        },
        court: {
          select: {
            id: true,
            courtNumber: true,
            courtName: true,
            direction: true,
          },
        },
      },
      orderBy: {
        startTime: 'desc',
      },
    });

    // Return in the format expected by frontend
    return {
      matches,
      totalMatches: matches.length,
      activeMatches: matches.filter((m) => m.status === 'IN_PROGRESS').length,
      completedMatches: matches.filter((m) => m.status === 'FINISHED').length,
      filters: {
        playerId: filters?.playerId || null,
        courtId: filters?.courtId || null,
      },
    };
  }

  // ============ Phase 3 Missing Endpoints ============
}
