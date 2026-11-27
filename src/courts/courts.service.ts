import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SelectPlayersDto, PlayerWithPosition } from './dto/select-players.dto';
import { PreSelectDto } from './dto/pre-select.dto';
import { UpdateCourtDto } from './dto/update-court.dto';
import { EndMatchDto } from './dto/end-match.dto';
import { Prisma, Player, MatchType } from '@prisma/client';
import {
  SessionsGateway,
  SessionEventType,
} from '../sessions/sessions.gateway';
import { GeminiService } from '../ai/gemini.service';
import { PointsService } from '../points/points.service';
import { RankedMatchService } from '../points/ranked/ranked-match.service';
import { NotificationsService } from '../notifications/notifications.service';
import { Language, DEFAULT_LANGUAGE } from '../common/constants/language.enum';
import {
  LEVEL_SHORT_LABELS,
  getLevelRank,
} from '../common/constants/level.constants';
import {
  assertNotBookedElsewhere,
  findPlayersBookedElsewhere,
  parsePreSelectedPlayerIds,
  type PromotedPreSelection,
  promotePendingPreSelections,
} from './court-pre-selection.helper';

/** What a court call needs to know about the court being called to. */
interface CallableCourt {
  id: string;
  sessionId: string;
  hostId: string;
  sessionName: string;
  courtName: string | null;
  courtNumber: number;
}

export interface PreSelectedPlayerInfo {
  playerId: string;
  position: number;
  player?: {
    id: string;
    playerNumber: number;
    name: string | null;
    gender: string | null;
    level: number | null;
    levelDescription: string | null;
    status: string;
    currentWaitTime: number;
    totalWaitTime: number;
    matchesPlayed: number;
  };
}

@Injectable()
export class CourtsService {
  private readonly logger = new Logger(CourtsService.name);

  constructor(
    private prisma: PrismaService,
    @Inject(forwardRef(() => SessionsGateway))
    private sessionsGateway: SessionsGateway,
    private geminiService: GeminiService,
    private pointsService: PointsService,
    private notificationsService: NotificationsService,
    private rankedMatches: RankedMatchService
  ) {}

  async findOne(id: string) {
    const court = await this.prisma.court.findUnique({
      where: { id },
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
            courtPosition: true,
          },
        },
        currentMatch: {
          select: {
            id: true,
            startTime: true,
            status: true,
          },
        },
        session: {
          select: {
            id: true,
            name: true,
            status: true,
          },
        },
      },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    return court;
  }

  async update(id: string, updateCourtDto: UpdateCourtDto) {
    const existingCourt = await this.prisma.court.findUnique({
      where: { id },
      include: {
        session: {
          select: {
            status: true,
          },
        },
      },
    });

    if (!existingCourt) {
      throw new NotFoundException('Court not found');
    }

    // Prevent updating if session is in progress or finished
    if (existingCourt.session.status !== 'PREPARING') {
      throw new BadRequestException(
        'Cannot update court configuration when session has started or finished'
      );
    }

    const updatedCourt = await this.prisma.court.update({
      where: { id },
      data: {
        courtName: updateCourtDto.courtName ?? undefined,
        direction: updateCourtDto.direction ?? undefined,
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
            courtPosition: true,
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

    return updatedCourt;
  }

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

    await this.announcePlayersSelected(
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

  /**
   * Calls the players of a court that just became READY.
   *
   * Every path that fills a court must go through here, or the players on it
   * are never called: the court-call modal, spoken announcement and push are
   * all driven by this.
   */
  /**
   * Gives players moved onto a court from its pre-selected list the same call
   * as a manual selection; without it only the first match of a session ever
   * calls anyone.
   * Best-effort: the move already happened, so a failed announcement must not
   * turn into a failed request.
   */
  private async announcePromotedPreSelections(
    sessionId: string,
    hostId: string,
    sessionName: string,
    promoted: PromotedPreSelection[]
  ) {
    for (const { courtId, playerIds } of promoted) {
      try {
        const promotedCourt = await this.prisma.court.findUniqueOrThrow({
          where: { id: courtId },
          select: { courtName: true, courtNumber: true },
        });
        await this.announcePlayersSelected(
          {
            id: courtId,
            sessionId,
            hostId,
            sessionName,
            courtName: promotedCourt.courtName,
            courtNumber: promotedCourt.courtNumber,
          },
          playerIds
        );
      } catch (error) {
        this.logger.error(
          `Failed to announce pre-selected players of court ${courtId}`,
          error
        );
      }
    }
  }

  private async announcePlayersSelected(
    court: CallableCourt,
    playerIds: string[]
  ) {
    // Emit realtime event with playerIds so clients can filter relevant notifications
    this.sessionsGateway.notifyEvent(
      court.sessionId,
      SessionEventType.PLAYERS_SELECTED,
      { courtId: court.id, playerIds }
    );

    const recipients = await this.findCallRecipients(court, playerIds);
    const courtDisplayName = court.courtName || `Sân ${court.courtNumber}`;

    // Also emit to each selected player's user room so the court-call modal
    // shows even when the player is not on the session page.
    for (const userId of recipients) {
      this.sessionsGateway.notifyUser(
        userId,
        SessionEventType.PLAYERS_SELECTED,
        {
          sessionId: court.sessionId,
          courtId: court.id,
          courtName: courtDisplayName,
          courtNumber: court.courtNumber,
          playerIds,
        }
      );
    }

    // The push reaches players whose app is backgrounded or closed, where the
    // socket event above never arrives. It also leaves a feed entry. Off the
    // request path: the host must not wait on FCM to see the court update.
    void this.pushCourtCall(court, courtDisplayName, recipients).catch(
      (error) =>
        this.logger.error(
          `Failed to push court call for court ${court.id}`,
          error
        )
    );
  }

  /**
   * Tells the players of a court that was just emptied that their call is
   * off, so an open call dialog and its spoken repeats stop. Its own event
   * rather than a user-targeted `players_deselected`: that name already means
   * "refetch" to every screen that listens for it.
   */
  private async cancelCourtCall(court: CallableCourt, playerIds: string[]) {
    const recipients = await this.findCallRecipients(court, playerIds);
    for (const userId of recipients) {
      this.sessionsGateway.notifyUser(
        userId,
        SessionEventType.COURT_CALL_CANCELLED,
        { sessionId: court.sessionId, courtId: court.id }
      );
    }
  }

  /** Linked accounts of [playerIds]; the host is never called to a court. */
  private async findCallRecipients(
    court: CallableCourt,
    playerIds: string[]
  ): Promise<string[]> {
    const players = await this.prisma.player.findMany({
      where: { id: { in: playerIds }, userId: { not: null } },
      select: { userId: true },
    });
    return players
      .map((p) => p.userId)
      .filter(
        (userId): userId is string => !!userId && userId !== court.hostId
      );
  }

  private async pushCourtCall(
    court: CallableCourt,
    courtDisplayName: string,
    userIds: string[]
  ) {
    // The `players_selected` action is what the push templates, the app and
    // the web feed already localise; `courtNumber` routes the push onto the
    // time-sensitive court-call channel.
    await Promise.allSettled(
      userIds.map((userId) =>
        this.notificationsService.createForUser(
          userId,
          'SESSION',
          'Your turn!',
          `Please go to ${courtDisplayName}. Your match is starting soon.`,
          {
            action: 'players_selected',
            userId,
            sessionId: court.sessionId,
            sessionName: court.sessionName,
            courtId: court.id,
            courtName: courtDisplayName,
            courtNumber: court.courtNumber,
          }
        )
      )
    );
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
      await this.cancelCourtCall(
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

    await this.announcePromotedPreSelections(
      court.sessionId,
      court.session.hostId,
      court.session.name,
      promoted
    );

    return result;
  }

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
    await this.announcePromotedPreSelections(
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

    if (isInUse) return updatedCourt;

    // The replacement may already be fully free, in which case the court fills
    // right away instead of waiting for the next match to end.
    const promoted = await this.prisma.$transaction((tx) =>
      promotePendingPreSelections(tx, court.sessionId)
    );
    await this.announcePromotedPreSelections(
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

  async getSuggestedPlayers(
    id: string,
    topCount?: number,
    useAi: boolean = false,
    language?: Language,
    matchType?: MatchType
  ) {
    const court = await this.prisma.court.findUnique({
      where: { id },
      include: {
        session: true,
      },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    if (court.session.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Cannot get suggested players for a session that is not in progress'
      );
    }

    const effectiveMatchType: MatchType =
      matchType || court.session.defaultMatchType || 'DOUBLES';
    const isSingles = effectiveMatchType === 'SINGLES';
    const minPlayers = isSingles ? 2 : 4;

    if (topCount !== undefined && topCount < minPlayers) {
      throw new BadRequestException(`topCount must be at least ${minPlayers}`);
    }

    // Players already booked into another court's next match are still
    // WAITING, but suggesting them would just be rejected on confirm.
    const bookedElsewhere = await findPlayersBookedElsewhere(
      this.prisma,
      court.sessionId,
      id
    );

    const waitingPlayers = await this.prisma.player.findMany({
      where: {
        sessionId: court.sessionId,
        status: 'WAITING',
        ...(bookedElsewhere.size > 0
          ? { id: { notIn: [...bookedElsewhere.keys()] } }
          : {}),
      },
      // `currentWaitTime` is a stored counter that no longer advances on its
      // own (see wait-time.utils.ts) — order by `waitingSince` instead, or
      // this matchmaking pick stops being longest-wait-first.
      orderBy: {
        waitingSince: 'asc',
      },
      take: topCount || undefined,
    });

    if (waitingPlayers.length < minPlayers) {
      throw new BadRequestException(
        'Not enough waiting players to start a match'
      );
    }

    // Use AI-powered suggestions if requested (doubles only)
    if (useAi && !isSingles) {
      this.logger.log(
        '[AI Suggestion] useAi=true, attempting AI-powered suggestions...'
      );
      try {
        const aiResult = await this.getAiSuggestedPlayers(
          waitingPlayers,
          language || DEFAULT_LANGUAGE
        );
        this.logger.log(
          '[AI Suggestion] Success! aiReason:',
          aiResult.aiReason
        );
        return aiResult;
      } catch (error) {
        this.logger.error(
          '[AI Suggestion] Failed, falling back to standard algorithm:',
          error
        );
        // Fall back to standard algorithm if AI fails
      }
    }

    // Singles: find 2 best-matched players
    if (isSingles) {
      const balancedSingles = this.findBalancedSingles(waitingPlayers);
      if (!balancedSingles) {
        throw new BadRequestException('Could not find balanced singles match');
      }

      const player1Score = this.getLevelScore(balancedSingles.player1.level);
      const player2Score = this.getLevelScore(balancedSingles.player2.level);

      return {
        pair1: {
          players: [balancedSingles.player1],
          totalLevelScore: player1Score,
        },
        pair2: {
          players: [balancedSingles.player2],
          totalLevelScore: player2Score,
        },
        scoreDifference: Math.abs(player1Score - player2Score),
        totalPlayersConsidered: waitingPlayers.length,
        usedAi: false,
      };
    }

    // Doubles: Standard algorithm
    const balancedPairs = this.findBalancedPairs(waitingPlayers);

    if (!balancedPairs) {
      throw new BadRequestException('Could not find balanced pairs');
    }

    const pair1TotalScore: number = balancedPairs.pair1.reduce(
      (sum: number, player) => sum + this.getLevelScore(player.level),
      0
    );
    const pair2TotalScore: number = balancedPairs.pair2.reduce(
      (sum: number, player) => sum + this.getLevelScore(player.level),
      0
    );

    return {
      pair1: {
        players: balancedPairs.pair1,
        totalLevelScore: pair1TotalScore,
      },
      pair2: {
        players: balancedPairs.pair2,
        totalLevelScore: pair2TotalScore,
      },
      scoreDifference: Math.abs(pair1TotalScore - pair2TotalScore),
      totalPlayersConsidered: waitingPlayers.length,
      usedAi: false,
    };
  }

  private async getAiSuggestedPlayers(
    waitingPlayers: Player[],
    language: Language = DEFAULT_LANGUAGE
  ) {
    const playersList = waitingPlayers
      .map(
        (p, i) =>
          `${i + 1}. ID:${p.id} - ${p.name || `Player ${p.playerNumber}`} (Skill: ${p.level ? LEVEL_SHORT_LABELS[p.level] : 'Unknown'}, Wait: ${p.totalWaitTime}s, Matches: ${p.matchesPlayed}, Desire: ${p.desire || 'None'})`
      )
      .join('\n');

    const prompt = `
You are a smart badminton match coordinator. Analyze the following waiting players and suggest the BEST 4 players to create a fair and enjoyable doubles match.

Waiting Players:
${playersList}

Consider these factors in order of priority:
1. Wait time fairness - players waiting longer should play first
2. Skill level balance - teams should be evenly matched
3. Player preferences (desire field) - respect if they want to play with specific people
4. Match history - avoid always pairing same players

Skill labels:
- 1 = Yếu
- 2 = TBY
- 3 = TB-
- 4 = TB
- 5 = TB+
- 6 = Khá
- 7 = BC
- 8 = CN

In the "reason" field, always refer to player skill with the short labels above (Yếu, TBY, TB-, TB, TB+, Khá, BC, CN). Do NOT use numeric labels like "Level 5", "Cấp 5", or "等级 5".

Return ONLY a raw JSON object in this exact format:
{
  "selectedPlayerIds": ["id1", "id2", "id3", "id4"],
  "pair1Ids": ["id1", "id2"],
  "pair2Ids": ["id3", "id4"],
  "reason": "Brief explanation of why these players were selected and paired this way"
}
    `;

    const responseText = await this.geminiService.generateText(
      prompt,
      language
    );
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);

    if (!jsonMatch) {
      throw new Error('AI did not return valid JSON');
    }

    interface AiMatchSuggestion {
      selectedPlayerIds: string[];
      pair1Ids: string[];
      pair2Ids: string[];
      reason: string;
    }

    const aiResult = JSON.parse(jsonMatch[0]) as AiMatchSuggestion;

    // Find the selected players from the waiting list
    const pair1Players = waitingPlayers.filter((p) =>
      aiResult.pair1Ids.includes(p.id)
    );
    const pair2Players = waitingPlayers.filter((p) =>
      aiResult.pair2Ids.includes(p.id)
    );

    if (pair1Players.length !== 2 || pair2Players.length !== 2) {
      throw new Error('AI returned invalid player selection');
    }

    const pair1TotalScore = pair1Players.reduce(
      (sum, player) => sum + this.getLevelScore(player.level),
      0
    );
    const pair2TotalScore = pair2Players.reduce(
      (sum, player) => sum + this.getLevelScore(player.level),
      0
    );

    return {
      pair1: {
        players: pair1Players,
        totalLevelScore: pair1TotalScore,
      },
      pair2: {
        players: pair2Players,
        totalLevelScore: pair2TotalScore,
      },
      scoreDifference: Math.abs(pair1TotalScore - pair2TotalScore),
      totalPlayersConsidered: waitingPlayers.length,
      usedAi: true,
      aiReason: aiResult.reason,
    };
  }

  // Helper functions
  private getLevelScore(level: number | null): number {
    const intermediateRank = getLevelRank(4) ?? 3;
    if (!level) return intermediateRank;
    return getLevelRank(level) ?? intermediateRank;
  }

  private findBalancedPairs(players: { level: number | null }[]): {
    pair1: { level: number | null }[];
    pair2: { level: number | null }[];
  } | null {
    if (players.length < 4) return null;

    let bestPairs: {
      pair1: { level: number | null }[];
      pair2: { level: number | null }[];
    } | null = null;
    let smallestDifference = Infinity;

    for (let i = 0; i < players.length - 3; i++) {
      for (let j = i + 1; j < players.length - 2; j++) {
        for (let k = j + 1; k < players.length - 1; k++) {
          for (let l = k + 1; l < players.length; l++) {
            const fourPlayers = [
              players[i],
              players[j],
              players[k],
              players[l],
            ];

            const combinations = [
              {
                pair1: [fourPlayers[0], fourPlayers[1]],
                pair2: [fourPlayers[2], fourPlayers[3]],
              },
              {
                pair1: [fourPlayers[0], fourPlayers[2]],
                pair2: [fourPlayers[1], fourPlayers[3]],
              },
              {
                pair1: [fourPlayers[0], fourPlayers[3]],
                pair2: [fourPlayers[1], fourPlayers[2]],
              },
            ];

            for (const combo of combinations) {
              const pair1Score =
                this.getLevelScore(combo.pair1[0].level) +
                this.getLevelScore(combo.pair1[1].level);
              const pair2Score =
                this.getLevelScore(combo.pair2[0].level) +
                this.getLevelScore(combo.pair2[1].level);
              const difference = Math.abs(pair1Score - pair2Score);

              if (difference < smallestDifference) {
                smallestDifference = difference;
                bestPairs = combo;
              }
            }
          }
        }
      }
    }

    return bestPairs;
  }

  private findBalancedSingles(players: { level: number | null }[]): {
    player1: { level: number | null };
    player2: { level: number | null };
  } | null {
    if (players.length < 2) return null;

    let bestMatch: {
      player1: { level: number | null };
      player2: { level: number | null };
    } | null = null;
    let smallestDifference = Infinity;

    for (let i = 0; i < players.length - 1; i++) {
      for (let j = i + 1; j < players.length; j++) {
        const score1 = this.getLevelScore(players[i].level);
        const score2 = this.getLevelScore(players[j].level);
        const difference = Math.abs(score1 - score2);

        if (difference < smallestDifference) {
          smallestDifference = difference;
          bestMatch = { player1: players[i], player2: players[j] };
        }
      }
    }

    return bestMatch;
  }
}
