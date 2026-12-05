import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Inject,
  forwardRef,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreatePlayerDto } from '../dto/create-player.dto';
import {
  generatePlayerJoinCode,
  initialPlayerStatus,
} from '../utils/player-helpers';
import { Gender, RegistrationStatus } from '@prisma/client';
import {
  SessionsGateway,
  SessionEventType,
} from '../../sessions/sessions.gateway';
import { FeeService } from '../../fee/fee.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { SessionAccessService } from '../../common/session-access/session-access.service';
import { PlayerClubMembershipService } from './player-club-membership.service';
import { getNextAvailablePlayerNumber } from '../utils/player-number.util';

/** Players registering themselves for a session (incl. join by code). */
@Injectable()
export class PlayerRegistrationService {
  private readonly logger = new Logger(PlayerRegistrationService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => SessionsGateway))
    private readonly sessionsGateway: SessionsGateway,
    private readonly feeService: FeeService,
    private readonly notificationsService: NotificationsService,
    private readonly access: SessionAccessService,
    private readonly clubMembership: PlayerClubMembershipService
  ) {}

  async registerPlayers(
    sessionId: string,
    currentUserId: string,
    playersData: CreatePlayerDto[],
    role?: string,
    accessCode?: string
  ) {
    // Validate session exists
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        name: true,
        hostId: true,
        clubId: true,
        isCrawled: true,
        isInternal: true,
        accessCode: true,
        registrationOpen: true,
        host: {
          select: {
            role: true,
          },
        },
        requiredLevels: true,
        players: {
          select: { playerNumber: true, userId: true },
        },
      },
      // Note: we need existing players to check for duplicates, which createdBulkInSession did via include: { players: true }
      // But let's follow the pattern or optimized one.
      // createBulkInSession used include: { players: true } to check duplicates in memory.
    });

    if (!session) {
      throw new NotFoundException('Session does not exist');
    }

    // Crawled (vãng lai) sessions are view-only — no registration/player mgmt
    if (session.isCrawled) {
      throw new ForbiddenException(
        'Crawled (vãng lai) sessions are view-only; registration is disabled.'
      );
    }

    // Host closed self-registration. Host/admin may still register; pending
    // requests already queued are untouched (approval is a separate path).
    if (
      !session.registrationOpen &&
      session.hostId !== currentUserId &&
      role !== 'ADMIN'
    ) {
      throw new ForbiddenException({
        message: 'Host has closed registration for this session',
        code: 'SESSION_REGISTRATION_CLOSED',
      });
    }

    // Validate access for internal sessions
    if (session.isInternal) {
      const isHostOrAdmin =
        session.hostId === currentUserId ||
        role === 'ADMIN' ||
        (await this.access.isManager(sessionId, currentUserId));
      const isAlreadyInSession = session.players?.some(
        (p: { userId?: string | null }) => p.userId === currentUserId
      );
      const matchesAccessCode = Boolean(
        accessCode &&
        session.accessCode &&
        accessCode.trim().toUpperCase() === session.accessCode.toUpperCase()
      );

      if (!isHostOrAdmin && !isAlreadyInSession && !matchesAccessCode) {
        throw new ForbiddenException('Mã truy cập kèo nội bộ không hợp lệ');
      }
    }

    // Determine initial status
    // If request is from Host -> APPROVED
    // If request is from User -> PENDING (unless we add logic to auto-approve)
    const isHost = session.hostId === currentUserId;
    const registrationStatus: RegistrationStatus =
      isHost || role === 'ADMIN' ? 'APPROVED' : 'PENDING';

    // Re-query to get full player list for duplicate check
    const fullSession = await this.prisma.session.findUnique({
      where: { id: sessionId },
      include: { players: true },
    });

    if (!fullSession) throw new NotFoundException('Session not found');

    // Validate player data
    const errors: string[] = [];

    // First pass: Validation
    for (const [index, playerData] of playersData.entries()) {
      // Validate Level
      if (fullSession.requiredLevels && fullSession.requiredLevels.length > 0) {
        if (!playerData.level) {
          errors.push(`Player ${index + 1}: Level required`);
        } else if (!fullSession.requiredLevels.includes(playerData.level)) {
          errors.push(
            `Player ${index + 1}: Level ${playerData.level} not allowed`
          );
        }
      }

      // ValidateUserId linkage
      if (playerData.userId) {
        if (playerData.userId !== currentUserId) {
          errors.push(`Player ${index + 1}: Cannot register for another user`);
        }
        const alreadyJoined = fullSession.players.some(
          (p) =>
            p.userId === currentUserId && p.registrationStatus !== 'REJECTED'
        );
        if (alreadyJoined) {
          errors.push(`You have already registered for this session`);
        }
      }

      // Note: playerNumber validation removed - backend will auto-assign available numbers
    }

    if (errors.length > 0) {
      throw new BadRequestException(`Validation errors: ${errors.join('; ')}`);
    }

    // Second pass: Assignment and create
    const existingSessionNumbers = fullSession.players.map(
      (p) => p.playerNumber
    );
    const currentlyTakenNumbers = new Set([...existingSessionNumbers]);

    // Create players with auto-assigned numbers
    const createdPlayers = await Promise.all(
      playersData.map(async (playerData) => {
        let playerNumber = playerData.playerNumber;

        // Auto-assign if not provided OR if already taken
        if (!playerNumber || currentlyTakenNumbers.has(playerNumber)) {
          playerNumber = getNextAvailablePlayerNumber(
            [],
            currentlyTakenNumbers
          );
        }
        currentlyTakenNumbers.add(playerNumber);

        const clubMembership =
          await this.clubMembership.resolveClubMembershipForPlayer({
            sessionClubId: fullSession.clubId,
            sessionStartTime: fullSession.startTime,
            userId: playerData.userId || currentUserId,
            isClubMember: playerData.isClubMember,
            clubId: playerData.clubId,
          });

        return this.prisma.player.create({
          data: {
            sessionId,
            playerNumber,
            name: playerData.name || null,
            gender: playerData.gender || null,
            level: playerData.level || null,
            levelDescription: playerData.levelDescription || null,
            phone: playerData.phone || null,
            userId: playerData.userId || null,
            createdByUserId: currentUserId, // Track who created this player
            joinCode: generatePlayerJoinCode(),
            preFilledByHost: playerData.preFilledByHost || false,
            confirmedByPlayer: playerData.confirmedByPlayer || false,
            requireConfirmInfo: playerData.requireConfirmInfo || false,
            isClubMember: clubMembership.isClubMember,
            clubId: clubMembership.clubId,
            clubFeeApplied: clubMembership.clubFeeApplied,
            status: initialPlayerStatus(fullSession),
            registrationStatus: registrationStatus,
            waitingSince:
              initialPlayerStatus(fullSession) === 'WAITING'
                ? new Date()
                : null,
          },
        });
      })
    );

    // Notify
    // We should probably have a specific event for REGISTER?
    // Or just PLAYER_CREATED is fine, but maybe frontend needs to know it's pending.
    // existing PLAYER_CREATED event sends payload with playerId.
    // Host will see it.

    for (const player of createdPlayers) {
      this.sessionsGateway.notifyEvent(
        sessionId,
        SessionEventType.PLAYER_CREATED,
        { playerId: player.id, registrationStatus }
      );
    }

    const approvers =
      registrationStatus === 'PENDING'
        ? await this.access.recipients(session, 'PLAYERS')
        : [];
    this.notificationsService.syncBadges(approvers);

    // Notify whoever can approve, skipping a host who is an ADMIN
    if (registrationStatus === 'PENDING') {
      const pendingPlayerNames = createdPlayers
        .map((p) => p.name || 'Guest')
        .join(', ');
      const activeApprovers = approvers.filter(
        (approverId) =>
          !(approverId === session.hostId && session.host?.role === 'ADMIN')
      );

      for (const approverId of activeApprovers) {
        this.sessionsGateway.notifyUser(
          approverId,
          SessionEventType.REGISTRATION_REQUEST,
          {
            sessionId,
            sessionName: session.name || 'Badminton Session',
            playerName: pendingPlayerNames,
            count: createdPlayers.length,
          }
        );
      }

      void this.notificationsService
        .sendPushNotification(activeApprovers, {
          id: `session-reg-${sessionId}-${Date.now()}`,
          type: 'SESSION',
          title: 'Yêu cầu tham gia kèo mới',
          message: `${pendingPlayerNames} muốn tham gia kèo "${session.name || 'Badminton Session'}".`,
          data: {
            action: 'session_registration_request',
            sessionId,
            sessionName: session.name || 'Badminton Session',
            playerName: pendingPlayerNames,
            count: createdPlayers.length,
          },
        })
        .catch((error: unknown) => {
          this.logger.warn(
            `Failed to send session registration push: ${error instanceof Error ? error.message : String(error)}`
          );
        });
    }

    // Notify users who were directly approved (host-added) - skip if host adds themselves
    if (registrationStatus === 'APPROVED') {
      for (const player of createdPlayers) {
        if (player.userId && player.userId !== session.hostId) {
          await this.notificationsService.createForUser(
            player.userId,
            'SESSION',
            'Bạn đã được thêm vào kèo',
            session.name || 'Badminton Session',
            {
              sessionId,
              sessionName: session.name,
              playerId: player.id,
              action: 'player_added',
            },
            {
              dedupeKey: `session:${sessionId}:player:${player.id}:added`,
              conflictMode: 'ONCE',
            }
          );
        }
      }
    }

    // Create payment records for registered players
    await Promise.all(
      createdPlayers.map((p) =>
        this.feeService.createPaymentRecordForPlayer(
          sessionId,
          p.id,
          session.hostId
        )
      )
    );

    return {
      createdPlayers,
      message: isHost ? 'Đăng ký slot thành công' : 'Đăng ký slot thành công',
    };
  }

  async joinByCode(joinByCodeDto: {
    sessionCode: string;
    name: string;
    gender?: Gender;
    level?: number;
    phone?: string;
  }) {
    const { sessionCode, name, gender, level, phone } = joinByCodeDto;

    // Find session by matching last 8 characters of sessionId with sessionCode
    const session = await this.prisma.session.findFirst({
      where: {
        id: {
          endsWith: sessionCode.toLowerCase(),
        },
        allowNewPlayers: true,
      },
      select: {
        id: true,
        name: true,
        status: true,
        autoCheckIn: true,
        numberOfCourts: true,
        maxPlayersPerCourt: true,
        allowNewPlayers: true,
        registrationOpen: true,
        requirePlayerInfo: true,
      },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // QR join skips host approval, so it must honour a closed registration.
    if (!session.registrationOpen) {
      throw new ForbiddenException({
        message: 'Host has closed registration for this session',
        code: 'SESSION_REGISTRATION_CLOSED',
      });
    }

    if (!session.allowNewPlayers) {
      throw new BadRequestException('Session does not allow new players');
    }

    // Get next player number
    const maxPlayerNumber = await this.prisma.player.findFirst({
      where: { sessionId: session.id },
      orderBy: { playerNumber: 'desc' },
      select: { playerNumber: true },
    });

    const nextPlayerNumber = (maxPlayerNumber?.playerNumber || 0) + 1;

    // Generate unique join code for new player
    let newJoinCode = generatePlayerJoinCode();
    while (
      await this.prisma.player.findUnique({ where: { joinCode: newJoinCode } })
    ) {
      newJoinCode = generatePlayerJoinCode();
    }

    // Create new player
    const newPlayer = await this.prisma.player.create({
      data: {
        sessionId: session.id,
        playerNumber: nextPlayerNumber,
        joinCode: newJoinCode,
        name,
        gender,
        level,
        phone,
        preFilledByHost: false,
        confirmedByPlayer: true,
        requireConfirmInfo: false,
        status: initialPlayerStatus(session),
        isJoined: true,
        isGuest: true,
        joinedAt: new Date(),
      },
    });

    return {
      player: {
        id: newPlayer.id,
        playerNumber: newPlayer.playerNumber,
        name: newPlayer.name,
        status: newPlayer.status,
        sessionId: newPlayer.sessionId,
        requireConfirmInfo: session.requirePlayerInfo,
        confirmedByPlayer: newPlayer.confirmedByPlayer,
        joinCode: newPlayer.joinCode,
      },
      session: {
        id: session.id,
        name: session.name,
        status: session.status,
        numberOfCourts: session.numberOfCourts,
        maxPlayersPerCourt: session.maxPlayersPerCourt,
      },
      message: `Successfully created as ${newPlayer.name} (Player ${newPlayer.playerNumber})`,
    };
  }

  // ============ Get Player Status by Guest Token ============

  async checkCode(code: string) {
    const player = await this.prisma.player.findUnique({
      where: { joinCode: code },
      select: { id: true, sessionId: true },
    });

    return {
      isPlayerCode: !!player,
      playerId: player?.id || null,
      sessionId: player?.sessionId || null,
    };
  }

  async linkAccount(playerId: string, userId: string) {
    // TODO: Implement account linking feature
    void playerId;
    void userId;
    return Promise.reject(
      new BadRequestException('Account linking feature coming soon')
    );
  }
}
