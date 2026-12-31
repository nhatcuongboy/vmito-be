import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UpdatePlayerDto } from './dto/update-player.dto';
import {
  SessionsGateway,
  SessionEventType,
} from '../sessions/sessions.gateway';
import { FeeService } from '../fee/fee.service';
import { liveWaitTime } from '../common/wait-time.utils';
import { SessionAccessService } from '../common/session-access/session-access.service';
import {
  hideOtherPlayerContacts,
  type IPlayerViewer,
} from '../common/utils/player-code.utils';
import { PlayerClubMembershipService } from './services/player-club-membership.service';
import { PlayerRosterService } from './services/player-roster.service';
import { PlayerRegistrationService } from './services/player-registration.service';
import { PlayerJoinRequestsService } from './services/player-join-requests.service';
import { PlayerSessionStateService } from './services/player-session-state.service';
import { PlayerSelfService } from './services/player-self.service';
import { PlayerStatsService } from './services/player-stats.service';

/**
 * Facade for session player use cases. Single-player find/update/remove live here.
 * Everything else is delegated to focused services under `./services/`, so
 * callers keep one entry point and an unchanged API.
 */
@Injectable()
export class PlayersService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => SessionsGateway))
    private readonly sessionsGateway: SessionsGateway,
    private readonly feeService: FeeService,
    private readonly clubMembership: PlayerClubMembershipService,
    private readonly roster: PlayerRosterService,
    private readonly registration: PlayerRegistrationService,
    private readonly joinRequests: PlayerJoinRequestsService,
    private readonly sessionState: PlayerSessionStateService,
    private readonly self: PlayerSelfService,
    private readonly stats: PlayerStatsService,
    private readonly sessionAccess: SessionAccessService
  ) {}

  async findOne(id: string, viewer?: IPlayerViewer) {
    const player = await this.prisma.player.findUnique({
      where: { id },
      include: {
        session: {
          select: {
            id: true,
            name: true,
            status: true,
            requirePlayerInfo: true,
            clubId: true,
            hostId: true,
          },
        },
        currentCourt: {
          select: {
            id: true,
            courtNumber: true,
            courtName: true,
          },
        },
        matchPlayers: {
          select: {
            match: {
              select: {
                id: true,
                startTime: true,
                endTime: true,
                status: true,
                courtId: true,
              },
            },
          },
          orderBy: {
            match: {
              startTime: 'desc',
            },
          },
          take: 5,
        },
      },
    });

    if (!player) {
      throw new NotFoundException('Player not found');
    }

    const [visiblePlayer] = hideOtherPlayerContacts(
      [player],
      viewer,
      await this.sessionAccess.canViewAsHost(player.session, viewer)
    );

    // The stored column is stale; derive the live value like GET /sessions/:id.
    return {
      ...visiblePlayer,
      currentWaitTime: liveWaitTime(player, player.session.status),
    };
  }

  async update(id: string, updatePlayerDto: UpdatePlayerDto) {
    const existingPlayer = await this.prisma.player.findUnique({
      where: { id },
      include: {
        session: true,
      },
    });

    if (!existingPlayer) {
      throw new NotFoundException('Player not found');
    }

    // Validate data based on session's requirePlayerInfo setting
    const { name, gender, level, confirmedByPlayer } = updatePlayerDto;

    if (confirmedByPlayer && existingPlayer.session.requirePlayerInfo) {
      if (!name || !gender || !level) {
        throw new BadRequestException(
          'Name, gender, and level are required for this session'
        );
      }
    }

    const clubMembership =
      await this.clubMembership.resolveClubMembershipForPlayer({
        sessionClubId: existingPlayer.session.clubId,
        sessionStartTime: existingPlayer.session.startTime,
        userId: existingPlayer.userId,
        isClubMember: updatePlayerDto.isClubMember,
        clubId: updatePlayerDto.clubId,
        currentIsClubMember: existingPlayer.isClubMember,
        currentClubId: existingPlayer.clubId,
      });

    const updatedPlayer = await this.prisma.player.update({
      where: { id },
      data: {
        name: updatePlayerDto.name,
        gender: updatePlayerDto.gender,
        level: updatePlayerDto.level,
        levelDescription: updatePlayerDto.levelDescription,
        phone: updatePlayerDto.phone,
        desire: updatePlayerDto.desire,
        confirmedByPlayer: updatePlayerDto.confirmedByPlayer,
        preFilledByHost: updatePlayerDto.preFilledByHost,
        requireConfirmInfo: updatePlayerDto.requireConfirmInfo,
        isClubMember: clubMembership.isClubMember,
        clubId: clubMembership.clubId,
        clubFeeApplied: clubMembership.clubFeeApplied,
      },
    });

    // Emit realtime event
    this.sessionsGateway.notifyEvent(
      existingPlayer.sessionId,
      SessionEventType.PLAYER_UPDATED,
      { playerId: id }
    );

    // Recalculate payment if any relevant field might have changed
    await this.feeService.recalculatePlayerPayment(
      existingPlayer.sessionId,
      id
    );

    return updatedPlayer;
  }

  async remove(id: string) {
    const existingPlayer = await this.prisma.player.findUnique({
      where: { id },
      include: {
        session: true,
      },
    });

    if (!existingPlayer) {
      throw new NotFoundException('Player not found');
    }

    // Prevent deletion if player is currently playing
    if (existingPlayer.status === 'PLAYING') {
      throw new BadRequestException(
        'Cannot delete a player who is currently playing'
      );
    }

    await this.prisma.player.delete({
      where: { id },
    });

    // Emit realtime event
    this.sessionsGateway.notifyEvent(
      existingPlayer.sessionId,
      SessionEventType.PLAYER_REMOVED,
      { playerId: id }
    );

    return { message: 'Player deleted successfully' };
  }

  // ---- PlayerRosterService
  createInSession(...args: Parameters<PlayerRosterService['createInSession']>) {
    return this.roster.createInSession(...args);
  }

  createBulkInSession(
    ...args: Parameters<PlayerRosterService['createBulkInSession']>
  ) {
    return this.roster.createBulkInSession(...args);
  }

  getBulkPlayersInfo(
    ...args: Parameters<PlayerRosterService['getBulkPlayersInfo']>
  ) {
    return this.roster.getBulkPlayersInfo(...args);
  }

  bulkUpdatePlayers(
    ...args: Parameters<PlayerRosterService['bulkUpdatePlayers']>
  ) {
    return this.roster.bulkUpdatePlayers(...args);
  }

  // ---- PlayerRegistrationService
  registerPlayers(
    ...args: Parameters<PlayerRegistrationService['registerPlayers']>
  ) {
    return this.registration.registerPlayers(...args);
  }

  joinByCode(...args: Parameters<PlayerRegistrationService['joinByCode']>) {
    return this.registration.joinByCode(...args);
  }

  checkCode(...args: Parameters<PlayerRegistrationService['checkCode']>) {
    return this.registration.checkCode(...args);
  }

  linkAccount(...args: Parameters<PlayerRegistrationService['linkAccount']>) {
    return this.registration.linkAccount(...args);
  }

  // ---- PlayerJoinRequestsService
  updatePlayerStatus(
    ...args: Parameters<PlayerJoinRequestsService['updatePlayerStatus']>
  ) {
    return this.joinRequests.updatePlayerStatus(...args);
  }

  findPendingRequests(
    ...args: Parameters<PlayerJoinRequestsService['findPendingRequests']>
  ) {
    return this.joinRequests.findPendingRequests(...args);
  }

  countPendingRequests(
    ...args: Parameters<PlayerJoinRequestsService['countPendingRequests']>
  ) {
    return this.joinRequests.countPendingRequests(...args);
  }

  findPendingRequestById(
    ...args: Parameters<PlayerJoinRequestsService['findPendingRequestById']>
  ) {
    return this.joinRequests.findPendingRequestById(...args);
  }

  batchUpdatePlayerStatus(
    ...args: Parameters<PlayerJoinRequestsService['batchUpdatePlayerStatus']>
  ) {
    return this.joinRequests.batchUpdatePlayerStatus(...args);
  }

  // ---- PlayerSessionStateService
  confirm(...args: Parameters<PlayerSessionStateService['confirm']>) {
    return this.sessionState.confirm(...args);
  }

  toggleInactive(
    ...args: Parameters<PlayerSessionStateService['toggleInactive']>
  ) {
    return this.sessionState.toggleInactive(...args);
  }

  checkIn(...args: Parameters<PlayerSessionStateService['checkIn']>) {
    return this.sessionState.checkIn(...args);
  }

  updatePlayerInSession(
    ...args: Parameters<PlayerSessionStateService['updatePlayerInSession']>
  ) {
    return this.sessionState.updatePlayerInSession(...args);
  }

  removePlayerFromSession(
    ...args: Parameters<PlayerSessionStateService['removePlayerFromSession']>
  ) {
    return this.sessionState.removePlayerFromSession(...args);
  }

  getPlayerForGuest(
    ...args: Parameters<PlayerSessionStateService['getPlayerForGuest']>
  ) {
    return this.sessionState.getPlayerForGuest(...args);
  }

  getPlayerStatusById(
    ...args: Parameters<PlayerSessionStateService['getPlayerStatusById']>
  ) {
    return this.sessionState.getPlayerStatusById(...args);
  }

  getPlayerStatus(
    ...args: Parameters<PlayerSessionStateService['getPlayerStatus']>
  ) {
    return this.sessionState.getPlayerStatus(...args);
  }

  // ---- PlayerSelfService
  getMySessions(...args: Parameters<PlayerSelfService['getMySessions']>) {
    return this.self.getMySessions(...args);
  }

  getUserRegistrations(
    ...args: Parameters<PlayerSelfService['getUserRegistrations']>
  ) {
    return this.self.getUserRegistrations(...args);
  }

  getMyJoinRequests(
    ...args: Parameters<PlayerSelfService['getMyJoinRequests']>
  ) {
    return this.self.getMyJoinRequests(...args);
  }

  withdrawMyJoinRequest(
    ...args: Parameters<PlayerSelfService['withdrawMyJoinRequest']>
  ) {
    return this.self.withdrawMyJoinRequest(...args);
  }

  withdrawMyJoinRequestPlayer(
    ...args: Parameters<PlayerSelfService['withdrawMyJoinRequestPlayer']>
  ) {
    return this.self.withdrawMyJoinRequestPlayer(...args);
  }

  getMyPlayersForSession(
    ...args: Parameters<PlayerSelfService['getMyPlayersForSession']>
  ) {
    return this.self.getMyPlayersForSession(...args);
  }

  // ---- PlayerStatsService
  getPlayerStatistics(
    ...args: Parameters<PlayerStatsService['getPlayerStatistics']>
  ) {
    return this.stats.getPlayerStatistics(...args);
  }

  getHostRecentPlayers(
    ...args: Parameters<PlayerStatsService['getHostRecentPlayers']>
  ) {
    return this.stats.getHostRecentPlayers(...args);
  }

  getHostRecentUsers(
    ...args: Parameters<PlayerStatsService['getHostRecentUsers']>
  ) {
    return this.stats.getHostRecentUsers(...args);
  }
}
