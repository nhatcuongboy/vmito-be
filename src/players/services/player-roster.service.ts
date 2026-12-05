import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreatePlayerDto } from '../dto/create-player.dto';
import {
  generatePlayerJoinCode,
  initialPlayerStatus,
} from '../utils/player-helpers';
import { Gender, PlayerStatus } from '@prisma/client';
import {
  SessionsGateway,
  SessionEventType,
} from '../../sessions/sessions.gateway';
import { FeeService } from '../../fee/fee.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PlayerClubMembershipService } from './player-club-membership.service';
import { getNextAvailablePlayerNumber } from '../utils/player-number.util';

/** Host-side roster: adding players to a session and bulk edits. */
@Injectable()
export class PlayerRosterService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => SessionsGateway))
    private readonly sessionsGateway: SessionsGateway,
    private readonly feeService: FeeService,
    private readonly notificationsService: NotificationsService,
    private readonly clubMembership: PlayerClubMembershipService
  ) {}

  async createInSession(sessionId: string, createPlayerDto: CreatePlayerDto) {
    // Validate session exists and get requiredLevels
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        name: true,
        hostId: true,
        clubId: true,
        startTime: true,
        status: true,
        autoCheckIn: true,
        requiredLevels: true,
        players: {
          select: { playerNumber: true },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    let { playerNumber } = createPlayerDto;
    const { level } = createPlayerDto;

    // Validate player level against session requiredLevels
    if (session.requiredLevels && session.requiredLevels.length > 0) {
      if (!level) {
        throw new BadRequestException(
          `This session requires players to have one of these levels: ${session.requiredLevels.join(', ')}. Please provide your level.`
        );
      }
      if (!session.requiredLevels.includes(level)) {
        throw new BadRequestException(
          `Your level (${level}) is not allowed in this session. Required levels: ${session.requiredLevels.join(', ')}`
        );
      }
    }

    // Determine player number
    if (!playerNumber) {
      const existingNumbers = session.players.map((p) => p.playerNumber);
      playerNumber = getNextAvailablePlayerNumber(existingNumbers, new Set());
    } else {
      // Check if player number already exists in this session
      const numberExists = session.players.some(
        (p) => p.playerNumber === playerNumber
      );

      if (numberExists) {
        throw new BadRequestException(
          'Player number already exists in this session'
        );
      }
    }

    let resolvedProfileId = createPlayerDto.profileId || null;
    let playerName = createPlayerDto.name || null;
    let playerGender = createPlayerDto.gender || null;
    let playerLevel = createPlayerDto.level || null;
    let playerPhone = createPlayerDto.phone || null;
    let playerUserId = createPlayerDto.userId || null;

    if (resolvedProfileId) {
      const existingProfile = await this.prisma.hostPlayerProfile.findUnique({
        where: { id: resolvedProfileId },
      });
      if (existingProfile) {
        playerName = existingProfile.name;
        playerGender = existingProfile.gender;
        playerLevel = existingProfile.level ?? playerLevel;
        playerPhone = existingProfile.phone || playerPhone;
        playerUserId = existingProfile.linkedUserId || playerUserId;
      }
    } else if (createPlayerDto.saveToRoster && playerName) {
      const newProfile = await this.prisma.hostPlayerProfile.create({
        data: {
          hostId: session.hostId,
          clubId: createPlayerDto.clubId || session.clubId || null,
          name: playerName.trim(),
          gender: playerGender,
          phone: playerPhone ? playerPhone.trim() : null,
          level: playerLevel,
        },
      });
      resolvedProfileId = newProfile.id;
    }

    const clubMembership =
      await this.clubMembership.resolveClubMembershipForPlayer({
        sessionClubId: session.clubId,
        sessionStartTime: session.startTime,
        userId: playerUserId,
        profileId: resolvedProfileId,
        isClubMember: createPlayerDto.isClubMember,
        clubId: createPlayerDto.clubId,
      });

    // Create player
    const newPlayer = await this.prisma.player.create({
      data: {
        sessionId,
        playerNumber,
        name: playerName,
        gender: playerGender,
        level: playerLevel,
        levelDescription: createPlayerDto.levelDescription || null,
        phone: playerPhone,
        userId: playerUserId,
        profileId: resolvedProfileId,
        joinCode: generatePlayerJoinCode(),
        preFilledByHost: createPlayerDto.preFilledByHost || false,
        confirmedByPlayer: createPlayerDto.confirmedByPlayer || false,
        requireConfirmInfo: createPlayerDto.requireConfirmInfo || false,
        isClubMember: clubMembership.isClubMember,
        clubId: clubMembership.clubId,
        clubFeeApplied: clubMembership.clubFeeApplied,
        status: initialPlayerStatus(session),
        // waitingSince only runs for a WAITING player (realtime wait time)
        waitingSince:
          initialPlayerStatus(session) === 'WAITING' ? new Date() : null,
      },
    });

    // Emit realtime event
    this.sessionsGateway.notifyEvent(
      sessionId,
      SessionEventType.PLAYER_CREATED,
      { playerId: newPlayer.id }
    );

    // Notify user if they were added to the session (skip if host adds themselves)
    if (newPlayer.userId && newPlayer.userId !== session.hostId) {
      await this.notificationsService.createForUser(
        newPlayer.userId,
        'SESSION',
        'Bạn đã được thêm vào kèo',
        session.name || 'Badminton Session',
        {
          sessionId,
          sessionName: session.name,
          playerId: newPlayer.id,
          action: 'player_added',
        },
        {
          dedupeKey: `session:${sessionId}:player:${newPlayer.id}:added`,
          conflictMode: 'ONCE',
        }
      );
    }

    // Create payment record if session has fee config
    await this.feeService.createPaymentRecordForPlayer(
      sessionId,
      newPlayer.id,
      session.hostId
    );

    return newPlayer;
  }

  async createBulkInSession(sessionId: string, playersData: CreatePlayerDto[]) {
    // Validate session exists
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      include: {
        players: true,
      },
    });

    if (!session) {
      throw new NotFoundException('Session does not exist');
    }

    // Calculate max players allowed
    // const maxPlayers = session.numberOfCourts * session.maxPlayersPerCourt; // Unused variable removed

    // Validate player data
    const errors: string[] = [];
    const providedNumbers = new Set<number>();

    // First pass: Validate provided data
    for (const [index, playerData] of playersData.entries()) {
      // Validate level against session's requiredLevels
      if (session.requiredLevels && session.requiredLevels.length > 0) {
        if (!playerData.level) {
          errors.push(
            `Player ${index + 1}: level is required. Required levels: ${session.requiredLevels.join(', ')}`
          );
        } else if (!session.requiredLevels.includes(playerData.level)) {
          errors.push(
            `Player ${index + 1}: level ${playerData.level} is not allowed. Required levels: ${session.requiredLevels.join(', ')}`
          );
        }
      }

      if (playerData.playerNumber) {
        // Check for duplicate playerNumber in request
        if (providedNumbers.has(playerData.playerNumber)) {
          errors.push(
            `Player ${index + 1}: playerNumber ${playerData.playerNumber} already exists in the request`
          );
        }
        providedNumbers.add(playerData.playerNumber);

        // Check if playerNumber already exists in session
        const existingPlayer = session.players.find(
          (p) => p.playerNumber === playerData.playerNumber
        );
        if (existingPlayer) {
          errors.push(
            `Player ${index + 1}: playerNumber ${playerData.playerNumber} already exists in the session`
          );
        }
      }
    }

    if (errors.length > 0) {
      throw new BadRequestException(`Validation errors: ${errors.join('; ')}`);
    }

    // Second pass: Assign numbers and create
    const existingSessionNumbers = session.players.map((p) => p.playerNumber);
    const currentlyTakenNumbers = new Set([
      ...existingSessionNumbers,
      ...Array.from(providedNumbers),
    ]);

    // Create players
    const createdPlayers = await Promise.all(
      playersData.map(async (playerData) => {
        let playerNumber = playerData.playerNumber;

        if (!playerNumber) {
          playerNumber = getNextAvailablePlayerNumber(
            [],
            currentlyTakenNumbers
          );
          currentlyTakenNumbers.add(playerNumber);
        }

        let resolvedProfileId = playerData.profileId || null;
        let playerName = playerData.name || null;
        let playerGender = playerData.gender || null;
        let playerLevel = playerData.level || null;
        let playerPhone = playerData.phone || null;
        let playerUserId = playerData.userId || null;

        if (resolvedProfileId) {
          const existingProfile =
            await this.prisma.hostPlayerProfile.findUnique({
              where: { id: resolvedProfileId },
            });
          if (existingProfile) {
            playerName = existingProfile.name;
            playerGender = existingProfile.gender;
            playerLevel = existingProfile.level ?? playerLevel;
            playerPhone = existingProfile.phone || playerPhone;
            playerUserId = existingProfile.linkedUserId || playerUserId;
          }
        } else if (playerData.saveToRoster && playerName) {
          const newProfile = await this.prisma.hostPlayerProfile.create({
            data: {
              hostId: session.hostId,
              clubId: playerData.clubId || session.clubId || null,
              name: playerName.trim(),
              gender: playerGender,
              phone: playerPhone ? playerPhone.trim() : null,
              level: playerLevel,
            },
          });
          resolvedProfileId = newProfile.id;
        }

        const clubMembership =
          await this.clubMembership.resolveClubMembershipForPlayer({
            sessionClubId: session.clubId,
            sessionStartTime: session.startTime,
            userId: playerUserId,
            profileId: resolvedProfileId,
            isClubMember: playerData.isClubMember,
            clubId: playerData.clubId,
          });

        return this.prisma.player.create({
          data: {
            sessionId,
            playerNumber: playerNumber,
            name: playerName,
            gender: playerGender,
            level: playerLevel,
            levelDescription: playerData.levelDescription || null,
            phone: playerPhone,
            userId: playerUserId,
            profileId: resolvedProfileId,
            joinCode: generatePlayerJoinCode(),
            preFilledByHost: playerData.preFilledByHost || false,
            confirmedByPlayer: playerData.confirmedByPlayer || false,
            requireConfirmInfo: playerData.requireConfirmInfo || false,
            isClubMember: clubMembership.isClubMember,
            clubId: clubMembership.clubId,
            clubFeeApplied: clubMembership.clubFeeApplied,
            status: initialPlayerStatus(session),
            waitingSince:
              initialPlayerStatus(session) === 'WAITING' ? new Date() : null,
          },
        });
      })
    );

    // Get updated session
    const updatedSession = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    // Create payment records for all created players
    await Promise.all(
      createdPlayers.map((p) =>
        this.feeService.createPaymentRecordForPlayer(
          sessionId,
          p.id,
          session.hostId
        )
      )
    );

    // Notify users who were added to the session (skip if host adds themselves)
    const addedPlayerByUserId = new Map(
      createdPlayers.flatMap((player) =>
        player.userId && player.userId !== session.hostId
          ? [[player.userId, player] as const]
          : []
      )
    );
    await this.notificationsService.createManyForUsers(
      [...addedPlayerByUserId.keys()],
      'SESSION',
      'Bạn đã được thêm vào kèo',
      session.name || 'Badminton Session',
      { sessionId, sessionName: session.name, action: 'player_added' },
      {
        dedupeKey: (userId) =>
          `session:${sessionId}:player:${addedPlayerByUserId.get(userId)!.id}:added`,
        dataForUser: (userId) => ({
          sessionId,
          sessionName: session.name,
          playerId: addedPlayerByUserId.get(userId)!.id,
          action: 'player_added',
        }),
      }
    );

    return {
      createdPlayers,
      session: updatedSession,
      message: `${createdPlayers.length} players created successfully`,
    };
  }

  async getBulkPlayersInfo(sessionId: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      include: {
        players: {
          select: { playerNumber: true },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    const maxPlayers = session.numberOfCourts * session.maxPlayersPerCourt;
    const existingPlayerNumbers = session.players.map((p) => p.playerNumber);
    const availablePlayerNumbers: number[] = [];

    for (let i = 1; i <= maxPlayers; i++) {
      if (!existingPlayerNumbers.includes(i)) {
        availablePlayerNumbers.push(i);
      }
    }

    return {
      sessionId: session.id,
      sessionName: session.name,
      maxPlayers,
      currentPlayersCount: session.players.length,
      availableSlots: maxPlayers - session.players.length,
      availablePlayerNumbers,
      existingPlayerNumbers,
    };
  }

  async bulkUpdatePlayers(
    sessionId: string,
    players: Array<{
      id?: string;
      name?: string;
      gender?: Gender | null;
      level?: number | null;
      levelDescription?: string;
      desire?: string;
      status?: PlayerStatus;
      preFilledByHost?: boolean;
      confirmedByPlayer?: boolean;
      requireConfirmInfo?: boolean;
      isClubMember?: boolean;
      clubId?: string | null;
      // Deprecated: accepted from older clients but never written
      customFee?: unknown;
    }>
  ) {
    // Check if session exists
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // Validate that all players have an id
    for (const player of players) {
      if (!player.id) {
        throw new BadRequestException('All players must have an id');
      }
    }

    // Update all players in parallel
    const updatedPlayers = await Promise.all(
      players.map(async (playerData) => {
        const { id, customFee: _customFee, ...updateData } = playerData;

        // Verify player belongs to this session
        const existingPlayer = await this.prisma.player.findFirst({
          where: { id, sessionId },
        });

        if (!existingPlayer) {
          throw new NotFoundException(`Player ${id} not found in this session`);
        }

        return this.prisma.player.update({
          where: { id },
          data: updateData,
        });
      })
    );

    // Recalculate payments for all updated players
    await Promise.all(
      updatedPlayers.map((p) =>
        this.feeService.recalculatePlayerPayment(sessionId, p.id)
      )
    );

    // Emit realtime event
    this.sessionsGateway.notifyEvent(
      sessionId,
      SessionEventType.PLAYER_UPDATED,
      { bulkUpdate: true, count: updatedPlayers.length }
    );

    return { updatedPlayers };
  }
}
