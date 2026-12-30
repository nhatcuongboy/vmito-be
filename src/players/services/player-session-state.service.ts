import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Inject,
  forwardRef,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ConfirmPlayerDto } from '../dto/confirm-player.dto';
import { Gender, PlayerStatus } from '@prisma/client';
import {
  SessionsGateway,
  SessionEventType,
} from '../../sessions/sessions.gateway';
import { FeeService } from '../../fee/fee.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { liveWaitTime } from '../../common/wait-time.utils';
import {
  hidePlayerCode,
  hidePlayerContact,
} from '../../common/utils/player-code.utils';
import { PlayerClubMembershipService } from './player-club-membership.service';

/** A player's state inside a session: check-in, inactive, edits, status lookups. */
@Injectable()
export class PlayerSessionStateService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => SessionsGateway))
    private readonly sessionsGateway: SessionsGateway,
    private readonly feeService: FeeService,
    private readonly notificationsService: NotificationsService,
    private readonly clubMembership: PlayerClubMembershipService
  ) {}

  /**
   * Open to guests, who are not signed in, so the result carries no code and
   * only the phone number this request sent.
   */
  async confirm(id: string, confirmPlayerDto: ConfirmPlayerDto) {
    const player = await this.saveConfirmation(id, confirmPlayerDto);
    return {
      ...hidePlayerCode(player),
      phone: confirmPlayerDto.phone ?? null,
    };
  }

  private async saveConfirmation(
    id: string,
    confirmPlayerDto: ConfirmPlayerDto
  ) {
    const existingPlayer = await this.prisma.player.findUnique({
      where: { id },
      include: {
        session: true,
      },
    });

    if (!existingPlayer) {
      throw new NotFoundException('Player not found');
    }

    // For sessions requiring player info, validate data
    if (existingPlayer.session.requirePlayerInfo) {
      const { name, gender, level } = confirmPlayerDto;

      if (!name || !gender || !level) {
        throw new BadRequestException(
          'Name, gender, and level are required for this session'
        );
      }

      return this.prisma.player.update({
        where: { id },
        data: {
          name,
          gender,
          level,
          levelDescription: confirmPlayerDto.levelDescription,
          phone: confirmPlayerDto.phone,
          confirmedByPlayer: true,
          desire: confirmPlayerDto.desire,
        },
      });
    } else {
      // For sessions not requiring info, just confirm
      return this.prisma.player.update({
        where: { id },
        data: {
          name: confirmPlayerDto.name,
          gender: confirmPlayerDto.gender,
          level: confirmPlayerDto.level,
          levelDescription: confirmPlayerDto.levelDescription,
          phone: confirmPlayerDto.phone,
          desire: confirmPlayerDto.desire,
          confirmedByPlayer: true,
        },
      });
    }
  }

  async toggleInactive(sessionId: string, playerId: string) {
    // Check if session exists
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // Check if player exists in this session
    const existingPlayer = await this.prisma.player.findFirst({
      where: {
        id: playerId,
        sessionId: sessionId,
      },
    });

    if (!existingPlayer) {
      throw new NotFoundException('Player not found in this session');
    }

    // Determine new status
    // If player is INACTIVE, switch to WAITING
    // Otherwise switch to INACTIVE
    let newStatus: PlayerStatus = 'INACTIVE';
    if (existingPlayer.status === 'INACTIVE') {
      newStatus = 'WAITING';
    } else {
      newStatus = 'INACTIVE';
    }

    // Check if player is currently playing before setting to inactive
    if (newStatus === 'INACTIVE' && existingPlayer.status === 'PLAYING') {
      throw new BadRequestException(
        'Cannot set player to inactive while they are playing'
      );
    }

    // Leaving WAITING for INACTIVE ends this wait stint — bank it into
    // totalWaitTime now, same as a match start does, since nothing else
    // will once waitingSince is cleared below. Only a running session
    // accrues wait — a PREPARING clock is restarted at start anyway.
    const waitTimeMinutes =
      session.status === 'IN_PROGRESS' &&
      existingPlayer.status === 'WAITING' &&
      existingPlayer.waitingSince
        ? Math.floor(
            (Date.now() - new Date(existingPlayer.waitingSince).getTime()) /
              60000
          )
        : 0;

    // Update player status
    const updatedPlayer = await this.prisma.player.update({
      where: { id: playerId },
      data: {
        status: newStatus,
        // Set waitingSince when returning to WAITING, clear when going inactive
        waitingSince: newStatus === 'WAITING' ? new Date() : null,
        // Resuming a player nobody has checked in yet is their first
        // check-in. This also keeps app versions without a check-in button
        // consistent. Pausing never clears it: a break is not a no-show.
        ...(newStatus === 'WAITING' && !existingPlayer.checkedInAt
          ? { checkedInAt: new Date() }
          : {}),
        ...(waitTimeMinutes > 0
          ? {
              currentWaitTime: 0,
              totalWaitTime: { increment: waitTimeMinutes },
            }
          : {}),
      },
    });

    // Emit realtime event
    this.sessionsGateway.notifyEvent(
      sessionId,
      SessionEventType.PLAYER_UPDATED,
      { playerId }
    );

    return updatedPlayer;
  }

  /**
   * Host marks a player as present. Idempotent: a second call changes
   * nothing, so a double tap cannot restart the wait clock.
   */
  async checkIn(sessionId: string, playerId: string) {
    const existingPlayer = await this.prisma.player.findFirst({
      where: { id: playerId, sessionId },
    });

    if (!existingPlayer) {
      throw new NotFoundException('Player not found in this session');
    }

    if (existingPlayer.checkedInAt) {
      return existingPlayer;
    }

    const updatedPlayer = await this.prisma.player.update({
      where: { id: playerId },
      data: {
        checkedInAt: new Date(),
        ...(existingPlayer.status === 'INACTIVE'
          ? { status: 'WAITING', waitingSince: new Date(), currentWaitTime: 0 }
          : {}),
      },
    });

    this.sessionsGateway.notifyEvent(
      sessionId,
      SessionEventType.PLAYER_UPDATED,
      { playerId }
    );

    return updatedPlayer;
  }

  async updatePlayerInSession(
    sessionId: string,
    playerId: string,
    updateData: {
      name?: string;
      gender?: Gender | null;
      level?: number | null;
      levelDescription?: string;
      desire?: string;
      phone?: string | null;
      status?: PlayerStatus;
      preFilledByHost?: boolean;
      confirmedByPlayer?: boolean;
      requireConfirmInfo?: boolean;
      isClubMember?: boolean;
      clubId?: string | null;
      userId?: string | null;
    }
  ) {
    // Check if session exists
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // Check if player exists in this session
    const existingPlayer = await this.prisma.player.findFirst({
      where: {
        id: playerId,
        sessionId: sessionId,
      },
    });

    if (!existingPlayer) {
      throw new NotFoundException('Player not found in this session');
    }

    // Validate name is required
    if (updateData.name !== undefined && updateData.name.trim() === '') {
      throw new BadRequestException('Player name is required');
    }

    const clubMembership =
      await this.clubMembership.resolveClubMembershipForPlayer({
        sessionClubId: session.clubId,
        sessionStartTime: session.startTime,
        userId: updateData.userId ?? existingPlayer.userId,
        isClubMember: updateData.isClubMember,
        clubId: updateData.clubId,
        currentIsClubMember: existingPlayer.isClubMember,
        currentClubId: existingPlayer.clubId,
      });

    // Update the player
    const updatedPlayer = await this.prisma.player.update({
      where: { id: playerId },
      data: {
        name: updateData.name?.trim() ?? existingPlayer.name,
        gender:
          updateData.gender !== undefined
            ? updateData.gender
            : existingPlayer.gender,
        level:
          updateData.level !== undefined
            ? updateData.level
            : existingPlayer.level,
        levelDescription:
          updateData.levelDescription ?? existingPlayer.levelDescription,
        desire: updateData.desire ?? existingPlayer.desire,
        // The host edit form sends null to clear the number; omitting the key
        // keeps it. This field used to be dropped, so edits never saved a
        // phone added after registration.
        phone:
          updateData.phone !== undefined
            ? updateData.phone?.trim() || null
            : existingPlayer.phone,
        status: updateData.status ?? existingPlayer.status,
        preFilledByHost:
          updateData.preFilledByHost !== undefined
            ? updateData.preFilledByHost
            : existingPlayer.preFilledByHost,
        confirmedByPlayer:
          updateData.confirmedByPlayer !== undefined
            ? updateData.confirmedByPlayer
            : existingPlayer.confirmedByPlayer,
        requireConfirmInfo:
          updateData.requireConfirmInfo !== undefined
            ? updateData.requireConfirmInfo
            : existingPlayer.requireConfirmInfo,
        userId: updateData.userId !== undefined ? updateData.userId : undefined,
        isClubMember: clubMembership.isClubMember,
        clubId: clubMembership.clubId,
        clubFeeApplied: clubMembership.clubFeeApplied,
      },
    });

    // Recalculate payment
    await this.feeService.recalculatePlayerPayment(sessionId, playerId);

    // Co-hosts and other open screens refetch on this, like the other
    // player mutations; without it a host edit stayed invisible elsewhere
    // until the next resume.
    this.sessionsGateway.notifyEvent(
      sessionId,
      SessionEventType.PLAYER_UPDATED,
      { playerId }
    );

    return updatedPlayer;
  }

  async removePlayerFromSession(sessionId: string, playerId: string) {
    // Check if session exists
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { name: true, hostId: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // Check if player exists in this session
    const existingPlayer = await this.prisma.player.findFirst({
      where: {
        id: playerId,
        sessionId: sessionId,
      },
    });

    if (!existingPlayer) {
      throw new NotFoundException('Player not found in this session');
    }

    // Check if player is currently playing
    if (existingPlayer.status === 'PLAYING') {
      throw new BadRequestException(
        'Cannot delete player who is currently playing. End their match first.'
      );
    }

    // Delete the player
    await this.prisma.player.delete({
      where: { id: playerId },
    });

    // Notify user if they were removed from the session (skip if host removes themselves)
    if (existingPlayer.userId && existingPlayer.userId !== session.hostId) {
      await this.notificationsService.createForUser(
        existingPlayer.userId,
        'SESSION',
        'Bạn đã bị xóa khỏi kèo',
        session.name || 'Badminton Session',
        {
          sessionId,
          sessionName: session.name,
          playerId: existingPlayer.id,
          action: 'player_removed',
        },
        {
          dedupeKey: `session:${sessionId}:player:${existingPlayer.id}:removed`,
          conflictMode: 'ONCE',
        }
      );
    }

    return { message: 'Player deleted successfully' };
  }

  /** Without the player's code, only what the session page already shows. */
  async getPlayerForGuest(playerId: string, code?: string) {
    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      select: {
        id: true,
        playerNumber: true,
        name: true,
        gender: true,
        level: true,
        levelDescription: true,
        phone: true,
        desire: true,
        confirmedByPlayer: true,
        requireConfirmInfo: true,
        joinCode: true,
        session: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (!player) {
      throw new NotFoundException('Player not found');
    }

    return code && code === player.joinCode
      ? player
      : hidePlayerContact(player);
  }

  async getPlayerStatusById(playerId: string, joinCode: string) {
    if (!joinCode) {
      throw new BadRequestException('Join code is required');
    }

    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      select: {
        id: true,
        joinCode: true,
        sessionId: true,
      },
    });

    if (!player) {
      throw new NotFoundException('Player not found');
    }

    if (player.joinCode !== joinCode) {
      throw new ForbiddenException('Invalid join code');
    }

    // Fetch full session data for guest
    const session = await this.prisma.session.findUnique({
      where: { id: player.sessionId },
      include: {
        // Guests see who runs the session, not the host's contact details
        host: { select: { id: true, name: true } },
        courts: {
          include: {
            currentMatch: {
              include: {
                players: {
                  include: {
                    player: true,
                  },
                },
              },
            },
            currentPlayers: true,
          },
          orderBy: { courtNumber: 'asc' },
        },
        players: {
          include: {
            currentCourt: true,
          },
          orderBy: { playerNumber: 'asc' },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // The code belongs to one player: it does not open the others' details.
    const hideOthers = <T extends { id: string }>(other: T) =>
      other.id === player.id ? other : hidePlayerContact(other);

    return {
      playerId: player.id,
      sessionId: player.sessionId,
      verified: true,
      session: {
        ...session,
        players: session.players.map(hideOthers),
        courts: session.courts.map((court) => ({
          ...court,
          currentPlayers: court.currentPlayers.map(hideOthers),
          currentMatch: court.currentMatch && {
            ...court.currentMatch,
            players: court.currentMatch.players.map((matchPlayer) => ({
              ...matchPlayer,
              player: hideOthers(matchPlayer.player),
            })),
          },
        })),
      },
    };
  }

  // ============ Phase 4 Missing Endpoints ============

  async getPlayerStatus(guestToken: string) {
    // Parse guest token: guest_{sessionId}_{playerNumber}_{timestamp}
    const tokenParts = guestToken.split('_');
    if (tokenParts.length < 4 || tokenParts[0] !== 'guest') {
      throw new BadRequestException('Invalid guest token format');
    }

    const sessionId = tokenParts[1];
    const playerNumber = parseInt(tokenParts[2]);

    if (!sessionId || isNaN(playerNumber)) {
      throw new BadRequestException('Invalid guest token');
    }

    // Get player status
    const player = await this.prisma.player.findUnique({
      where: {
        sessionId_playerNumber: {
          sessionId,
          playerNumber,
        },
      },
      include: {
        session: {
          select: {
            id: true,
            name: true,
            status: true,
          },
        },
        currentCourt: {
          select: {
            id: true,
            courtNumber: true,
            courtName: true,
          },
        },
      },
    });

    if (!player) {
      throw new NotFoundException('Player not found');
    }

    if (!player.isJoined) {
      throw new BadRequestException('Player slot not filled yet');
    }

    // Format response
    return {
      id: player.id,
      playerNumber: player.playerNumber,
      name: player.name,
      status: player.status,
      currentWaitTime: liveWaitTime(player, player.session.status),
      totalWaitTime: player.totalWaitTime,
      matchesPlayed: player.matchesPlayed,
      currentCourtId: player.currentCourt?.courtNumber,
      courtName: player.currentCourt?.courtName,
      session: player.session,
      joinedAt: player.joinedAt,
    };
  }
}
