import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  PUBLIC_HOST_SELECT,
  toPublicHost,
} from '../../common/utils/public-host.utils';
import { liveWaitTime } from '../../common/wait-time.utils';
import {
  hideOtherPlayerContacts,
  withoutPhone,
} from '../../common/utils/player-code.utils';
import { VENUE_PUBLIC_OMIT } from '../../venues/venue-public-omit.constant';
import { SessionAccessService } from '../../common/session-access/session-access.service';

/** Session detail: who may open it, and what each viewer sees of the players. */
@Injectable()
export class SessionDetailService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionAccess: SessionAccessService
  ) {}

  async findOne(
    identifier: string,
    code?: string,
    user?: { userId: string; role?: string }
  ) {
    const session = await this.prisma.session.findFirst({
      where: {
        OR: [{ id: identifier }, { slug: identifier }],
      },
      include: {
        host: { select: PUBLIC_HOST_SELECT },
        venue: { omit: VENUE_PUBLIC_OMIT },
        courts: {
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
                desire: true,
                requireConfirmInfo: true,
                status: true,
                currentCourtId: true,
                courtPosition: true,
                updatedAt: true,
                isClubMember: true,
                clubId: true,
                club: {
                  select: {
                    id: true,
                    name: true,
                    color: true,
                  },
                },
              },
              orderBy: {
                courtPosition: 'asc',
              },
            },
            currentMatch: {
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
              },
            },
          },
        },
        players: {
          where: {
            registrationStatus: { in: ['APPROVED', 'PENDING'] },
          },
          orderBy: {
            playerNumber: 'asc',
          },
          select: {
            id: true,
            userId: true,
            playerNumber: true,
            name: true,
            gender: true,
            level: true,
            levelDescription: true,
            desire: true,
            currentWaitTime: true,
            totalWaitTime: true,
            waitingSince: true,
            matchesPlayed: true,
            status: true,
            currentCourtId: true,
            courtPosition: true,
            preFilledByHost: true,
            confirmedByPlayer: true,
            requireConfirmInfo: true,
            joinCode: true,
            phone: true,
            registrationStatus: true,
            isClubMember: true,
            clubId: true,

            club: {
              select: {
                id: true,
                name: true,
                color: true,
              },
            },
            currentCourt: {
              select: {
                id: true,
                courtName: true,
                courtNumber: true,
              },
            },
            user: {
              select: {
                image: true,
              },
            },
          },
        },
        feeConfig: true,
        club: {
          select: {
            id: true,
            name: true,
            color: true,
            feeConfigs: {
              where: {
                month: new Date().getMonth() + 1,
                year: new Date().getFullYear(),
              },
              select: {
                maleFeePerSession: true,
                femaleFeePerSession: true,
              },
              take: 1,
            },
          },
        },
        _count: {
          select: {
            players: {
              where: { registrationStatus: 'APPROVED' as const } as const,
            },
            courts: true,
          },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    const isHost = user
      ? await this.sessionAccess.canViewAsHost(session, user)
      : false;

    if (session.isInternal) {
      const isParticipant =
        user &&
        session.players.some(
          (p) =>
            p.userId === user.userId &&
            (p.registrationStatus === 'APPROVED' ||
              p.registrationStatus === 'PENDING')
        );
      const hasValidCode = Boolean(
        code &&
        session.accessCode &&
        code.trim().toUpperCase() === session.accessCode.toUpperCase()
      );

      if (!isHost && !isParticipant && !hasValidCode) {
        throw new ForbiddenException({
          code: 'SESSION_ACCESS_CODE_REQUIRED',
          message: 'Kèo nội bộ yêu cầu mã truy cập hợp lệ',
        });
      }
    }

    // Process courts to add position information to currentPlayers
    const processedCourts = session.courts.map((court) => {
      let playersWithPosition = [...court.currentPlayers];

      // If court has an active match, get positions from MatchPlayer
      if (court.currentMatch && court.currentMatch.players.length > 0) {
        const matchPlayerPositions = court.currentMatch.players.reduce(
          (acc, mp) => {
            acc[mp.playerId] = mp.position;
            return acc;
          },
          {} as Record<string, number>
        );

        // Sort players by their match position
        playersWithPosition = court.currentPlayers
          .map((player) => ({
            ...player,
            position: matchPlayerPositions[player.id] ?? 0,
          }))
          .sort((a, b) => a.position - b.position);
      } else {
        // For READY courts (no active match), use stored courtPosition
        playersWithPosition = court.currentPlayers.map((player) => ({
          ...player,
          position: player.courtPosition ?? 0,
        }));
      }

      return {
        ...court,
        currentPlayers: playersWithPosition,
      };
    });

    const allPlayers = hideOtherPlayerContacts(
      session.players,
      user,
      isHost
    ).map((p) => ({
      // The host's edit form is filled from here and saves the phone back
      ...(isHost ? p : withoutPhone(p)),
      // registrationStatus is already in the select
      // The stored counter only used to advance via a per-minute heartbeat
      // clients called while a page was open (see wait-time.utils.ts); derive
      // it from waitingSince instead so it's correct with no client polling.
      // Falls back to the stored value for rows predating that column.
      // Zero unless the session is IN_PROGRESS — see liveWaitTime.
      currentWaitTime: liveWaitTime(p, session.status),
    }));

    const approvedPlayers = allPlayers.filter(
      (p) => p.registrationStatus === 'APPROVED'
    );
    const pendingPlayers = allPlayers.filter(
      (p) => p.registrationStatus === 'PENDING'
    );

    return {
      ...session,
      host: toPublicHost(session.host),
      players: approvedPlayers,
      pendingPlayers: pendingPlayers,
      courts: processedCourts,
      club: session.club
        ? {
            ...session.club,
            currentMonthFee: session.club.feeConfigs[0] || null,
            feeConfigs: undefined,
          }
        : session.club,
    };
  }
}
