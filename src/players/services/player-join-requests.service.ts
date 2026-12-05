import {
  Injectable,
  NotFoundException,
  Inject,
  forwardRef,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import {
  SessionsGateway,
  SessionEventType,
} from '../../sessions/sessions.gateway';
import { FeeService } from '../../fee/fee.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { SessionAccessService } from '../../common/session-access/session-access.service';

/** Host review of pending registrations (approve / reject). */
@Injectable()
export class PlayerJoinRequestsService {
  private readonly logger = new Logger(PlayerJoinRequestsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => SessionsGateway))
    private readonly sessionsGateway: SessionsGateway,
    private readonly feeService: FeeService,
    private readonly notificationsService: NotificationsService,
    private readonly access: SessionAccessService
  ) {}

  async updatePlayerStatus(
    sessionId: string,
    playerId: string,
    status: 'APPROVED' | 'REJECTED',
    currentUserId: string,
    role?: string
  ) {
    // Check if session exists and user is Host
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { id: true, hostId: true, status: true, name: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.access.assertAccess(session, currentUserId, role, 'PLAYERS');

    // Check if player is in this session
    const existingPlayer = await this.prisma.player.findFirst({
      where: { id: playerId, sessionId },
    });

    if (!existingPlayer) {
      throw new NotFoundException('Player not found in this session');
    }

    this.access.assertNotOwnRecord(session.hostId, currentUserId, role, [
      existingPlayer.userId,
      existingPlayer.createdByUserId,
    ]);

    // Update status
    const updatedPlayer = await this.prisma.player.update({
      where: { id: playerId },
      data: {
        registrationStatus: status,
        // If Approved, effectively they are Waiting to play.
        // If Rejected, they stay in DB but marked Rejected.
      },
    });

    // Notify
    this.sessionsGateway.notifyEvent(
      sessionId,
      SessionEventType.PLAYER_UPDATED,
      { playerId, registrationStatus: status }
    );

    if (existingPlayer.registrationStatus === 'PENDING') {
      this.notificationsService.syncBadges(
        await this.access.recipients(session, 'PLAYERS')
      );
    }

    // Notify User specifically about their status update
    const targetUserId =
      existingPlayer.userId || existingPlayer.createdByUserId;
    if (targetUserId) {
      this.sessionsGateway.notifyUser(
        targetUserId,
        SessionEventType.REGISTRATION_STATUS_UPDATED,
        {
          sessionId,
          sessionName: session.name || 'Badminton Session',
          status,
          playerId,
        }
      );

      const isApproved = status === 'APPROVED';
      const action = isApproved
        ? 'session_registration_approved'
        : 'session_registration_rejected';
      const notifTitle = isApproved
        ? 'Yêu cầu tham gia kèo được duyệt'
        : 'Yêu cầu tham gia kèo bị từ chối';
      const notifMessage = isApproved
        ? `Yêu cầu tham gia kèo "${session.name || 'Badminton Session'}" của bạn đã được duyệt.`
        : `Yêu cầu tham gia kèo "${session.name || 'Badminton Session'}" của bạn không được chấp thuận.`;

      void this.notificationsService
        .createForUser(
          targetUserId,
          'SESSION',
          notifTitle,
          notifMessage,
          {
            action,
            sessionId,
            sessionName: session.name || 'Badminton Session',
            playerId: existingPlayer.id,
          },
          {
            dedupeKey: `session:${sessionId}:player:${existingPlayer.id}:${status.toLowerCase()}`,
            conflictMode: 'ONCE',
          }
        )
        .catch((error: unknown) => {
          this.logger.warn(
            `Failed to send session registration ${status.toLowerCase()} notification: ${error instanceof Error ? error.message : String(error)}`
          );
        });
    }

    // If Approved, create payment record if session has fee config
    if (status === 'APPROVED') {
      await this.feeService.createPaymentRecordForPlayer(
        sessionId,
        playerId,
        session.hostId
      );
    }

    return updatedPlayer;
  }

  /**
   * The host's own inbox — every role, ADMIN included, only sees requests
   * for sessions they host. An ADMIN reaches other hosts' requests per
   * session (roster), never as a system-wide list.
   */
  async findPendingRequests(hostId: string, page = 1, limit = 20) {
    const where: Prisma.PlayerWhereInput = {
      registrationStatus: 'PENDING',
      session: this.access.managedSessionWhere(hostId, 'PLAYERS'),
    };

    const skip = (page - 1) * limit;

    const [data, total] = await this.prisma.$transaction([
      this.prisma.player.findMany({
        where,
        include: {
          session: {
            select: {
              id: true,
              name: true,
              startTime: true,
              venue: { select: { name: true } },
            },
          },
          // Same shape as findPendingRequestById, so the list can show the
          // requester's avatar instead of initials.
          user: {
            select: { id: true, name: true, image: true },
          },
        },
        orderBy: {
          createdAt: 'asc',
        },
        skip,
        take: limit,
      }),
      this.prisma.player.count({ where }),
    ]);

    const registrations = await this.loadRegistrationSummaries(data);

    return {
      data: data.map((row) => ({
        ...row,
        registration: registrations.get(row.id) ?? null,
      })),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * What the list needs to show a registration as one unit: who registered it
   * and the status of every slot in it. Only PENDING rows are listed, so once
   * the registrant's own slot is decided a guest row would otherwise carry no
   * trace of who brought them. A registration is the slots one account
   * created in one session (`createdByUserId`, or the account's own slot).
   */
  private async loadRegistrationSummaries(
    rows: Array<{
      id: string;
      sessionId: string;
      userId: string | null;
      createdByUserId: string | null;
    }>
  ) {
    const groupOf = (row: {
      userId: string | null;
      createdByUserId: string | null;
    }) => row.createdByUserId ?? row.userId;
    const summaries = new Map<
      string,
      {
        registrant: {
          id: string;
          name: string | null;
          image: string | null;
        } | null;
        slots: Array<{
          id: string;
          name: string | null;
          userId: string | null;
          registrationStatus: string;
        }>;
      }
    >();
    const groupIds = [
      ...new Set(rows.map(groupOf).filter((id): id is string => !!id)),
    ];
    if (groupIds.length === 0) return summaries;

    const [slots, registrants] = await Promise.all([
      this.prisma.player.findMany({
        where: {
          sessionId: { in: [...new Set(rows.map((row) => row.sessionId))] },
          OR: [
            { createdByUserId: { in: groupIds } },
            { createdByUserId: null, userId: { in: groupIds } },
          ],
        },
        select: {
          id: true,
          sessionId: true,
          name: true,
          userId: true,
          createdByUserId: true,
          registrationStatus: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.user.findMany({
        where: { id: { in: groupIds } },
        select: { id: true, name: true, image: true },
      }),
    ]);
    const registrantById = new Map(registrants.map((user) => [user.id, user]));

    for (const row of rows) {
      const groupId = groupOf(row);
      if (!groupId) continue;
      summaries.set(row.id, {
        registrant: registrantById.get(groupId) ?? null,
        slots: slots
          .filter(
            (slot) =>
              slot.sessionId === row.sessionId && groupOf(slot) === groupId
          )
          .map(({ id, name, userId, registrationStatus }) => ({
            id,
            name,
            userId,
            registrationStatus,
          })),
      });
    }
    return summaries;
  }

  /** Same scope as {@link findPendingRequests}. */
  async countPendingRequests(hostId: string) {
    const where: Prisma.PlayerWhereInput = {
      registrationStatus: 'PENDING',
      session: this.access.managedSessionWhere(hostId, 'PLAYERS'),
    };

    const count = await this.prisma.player.count({ where });
    return { count };
  }

  async findPendingRequestById(
    playerId: string,
    hostId: string,
    role?: string
  ) {
    const where: Prisma.PlayerWhereInput = {
      id: playerId,
      registrationStatus: 'PENDING',
    };

    if (role !== 'ADMIN') {
      where.session = this.access.managedSessionWhere(hostId, 'PLAYERS');
    }

    const player = await this.prisma.player.findFirst({
      where,
      include: {
        session: {
          select: {
            id: true,
            name: true,
            startTime: true,
            hostName: true,
            host: { select: { id: true, name: true } },
            venue: {
              select: {
                name: true,
                address: true,
                newAddress: true,
                district: true,
                city: true,
                newDistrict: true,
                newCity: true,
              },
            },
          },
        },
        user: {
          select: { id: true, name: true, image: true },
        },
      },
    });

    if (!player) {
      throw new NotFoundException('Pending request not found');
    }

    // Collect ids of all pending slots registered by the same user in this
    // session so the client can approve/reject them as one group
    const groupId = player.createdByUserId ?? player.userId;
    let relatedPlayerIds = [player.id];
    // Full rows for the registration screen, so it renders from this one call
    // (the public session payload deliberately omits phone/createdByUserId).
    let relatedPlayers: Array<
      Prisma.PlayerGetPayload<{
        include: { user: { select: { id: true; name: true; image: true } } };
      }>
    > = [];
    let submitter: {
      id: string;
      name: string | null;
      image: string | null;
    } | null = null;
    if (groupId) {
      relatedPlayers = await this.prisma.player.findMany({
        where: {
          sessionId: player.sessionId,
          OR: [
            { createdByUserId: groupId },
            { createdByUserId: null, userId: groupId },
          ],
        },
        include: {
          user: { select: { id: true, name: true, image: true } },
        },
        orderBy: { createdAt: 'asc' },
      });
      // Every status, so the registration screen can show decided slots too;
      // `relatedPlayerIds` stays PENDING-only because the web approves/rejects
      // that list as one group.
      relatedPlayerIds = relatedPlayers
        .filter((s) => s.registrationStatus === 'PENDING')
        .map((s) => s.id);
      // The submitter's own slot may already be decided, so look the account up
      // directly instead of reading it off the pending siblings.
      submitter = await this.prisma.user.findUnique({
        where: { id: groupId },
        select: { id: true, name: true, image: true },
      });
    }

    // Count past sessions the requester has actually played, to help the
    // host judge the request (shown only if > 0 on the client)
    const sessionsPlayedCount = groupId
      ? await this.prisma.player.count({
          where: {
            userId: groupId,
            registrationStatus: 'APPROVED',
            session: { status: 'FINISHED' },
          },
        })
      : 0;

    return {
      ...player,
      relatedPlayerIds,
      relatedPlayers,
      submitter,
      sessionsPlayedCount,
    };
  }

  async batchUpdatePlayerStatus(
    playerIds: string[],
    status: 'APPROVED' | 'REJECTED',
    currentUserId: string,
    role?: string
  ) {
    // Fetch all players with their sessions
    const players = await this.prisma.player.findMany({
      where: {
        id: { in: playerIds },
        registrationStatus: 'PENDING',
      },
      include: {
        session: {
          select: { id: true, hostId: true, status: true, name: true },
        },
      },
    });

    if (players.length === 0) {
      throw new NotFoundException('No pending players found');
    }

    // Verify authorization for all sessions
    const sessions = new Map(players.map((p) => [p.session.id, p.session]));
    for (const session of sessions.values()) {
      await this.access.assertAccess(session, currentUserId, role, 'PLAYERS');
    }
    for (const player of players) {
      this.access.assertNotOwnRecord(
        player.session.hostId,
        currentUserId,
        role,
        [player.userId, player.createdByUserId]
      );
    }

    // Batch update
    await this.prisma.player.updateMany({
      where: { id: { in: players.map((p) => p.id) } },
      data: { registrationStatus: status },
    });

    // Send notifications and create payment records per player.
    // Done outside the update above (not wrapped in a $transaction) because
    // feeService.createPaymentRecordForPlayer runs its own queries on the
    // shared prisma client; nesting them inside an interactive transaction
    // starved the connection pool and made bulk approve/reject fail.
    for (const player of players) {
      this.sessionsGateway.notifyEvent(
        player.sessionId,
        SessionEventType.PLAYER_UPDATED,
        { playerId: player.id, registrationStatus: status }
      );

      const targetUserId = player.userId || player.createdByUserId;
      if (targetUserId) {
        this.sessionsGateway.notifyUser(
          targetUserId,
          SessionEventType.REGISTRATION_STATUS_UPDATED,
          {
            sessionId: player.sessionId,
            sessionName: player.session.name || 'Badminton Session',
            status,
            playerId: player.id,
          }
        );

        const isApproved = status === 'APPROVED';
        const action = isApproved
          ? 'session_registration_approved'
          : 'session_registration_rejected';
        const notifTitle = isApproved
          ? 'Yêu cầu tham gia kèo được duyệt'
          : 'Yêu cầu tham gia kèo bị từ chối';
        const notifMessage = isApproved
          ? `Yêu cầu tham gia kèo "${player.session.name || 'Badminton Session'}" của bạn đã được duyệt.`
          : `Yêu cầu tham gia kèo "${player.session.name || 'Badminton Session'}" của bạn không được chấp thuận.`;

        void this.notificationsService
          .createForUser(
            targetUserId,
            'SESSION',
            notifTitle,
            notifMessage,
            {
              action,
              sessionId: player.sessionId,
              sessionName: player.session.name || 'Badminton Session',
              playerId: player.id,
            },
            {
              dedupeKey: `session:${player.sessionId}:player:${player.id}:${status.toLowerCase()}`,
              conflictMode: 'ONCE',
            }
          )
          .catch((error: unknown) => {
            this.logger.warn(
              `Failed to send session registration bulk ${status.toLowerCase()} notification: ${error instanceof Error ? error.message : String(error)}`
            );
          });
      }

      if (status === 'APPROVED') {
        await this.feeService.createPaymentRecordForPlayer(
          player.sessionId,
          player.id,
          player.session.hostId
        );
      }
    }

    for (const session of sessions.values()) {
      this.notificationsService.syncBadges(
        await this.access.recipients(session, 'PLAYERS')
      );
    }

    return { updated: players.length, status };
  }
}
