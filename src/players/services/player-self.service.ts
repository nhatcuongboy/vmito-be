import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Inject,
  forwardRef,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { Prisma, SessionStatus, FavoriteType } from '@prisma/client';
import { removeVietnameseTones } from '../../common/utils/string.utils';
import {
  SessionsGateway,
  SessionEventType,
} from '../../sessions/sessions.gateway';
import { NotificationsService } from '../../notifications/notifications.service';
import { FavoritesService } from '../../favorites/favorites.service';
import { SessionAccessService } from '../../common/session-access/session-access.service';

/** The signed-in user's own sessions and join requests. */
@Injectable()
export class PlayerSelfService {
  private readonly logger = new Logger(PlayerSelfService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => SessionsGateway))
    private readonly sessionsGateway: SessionsGateway,
    private readonly notificationsService: NotificationsService,
    private readonly favoritesService: FavoritesService,
    private readonly access: SessionAccessService
  ) {}

  async getMySessions(
    userId: string,
    filters?: {
      page?: number;
      limit?: number;
      searchQuery?: string;
      sortBy?: string;
      sortOrder?: 'asc' | 'desc';
      status?: string;
      excludeStatuses?: SessionStatus[];
      favoriteOnly?: boolean;
    }
  ) {
    if (!userId) {
      throw new BadRequestException('User ID is required');
    }

    const page = filters?.page || 1;
    const limit = filters?.limit || 12;
    const skip = (page - 1) * limit;

    let favoriteIds: string[] | undefined;
    if (filters?.favoriteOnly) {
      favoriteIds = await this.favoritesService.getFavoritedTargetIds(
        userId,
        FavoriteType.SESSION
      );
      if (favoriteIds.length === 0) {
        return { data: [], total: 0, page, limit, totalPages: 0 };
      }
    }

    // Find all sessions that the current user has registered for (Pending/Approved)
    const where: Prisma.SessionWhereInput = {
      players: {
        some: {
          userId: userId,
          registrationStatus: {
            in: ['PENDING', 'APPROVED'],
          },
        },
      },
    };

    if (favoriteIds) {
      where.id = { in: favoriteIds };
    }

    if (filters?.status) {
      where.status = filters.status as SessionStatus;
    } else if (filters?.excludeStatuses && filters.excludeStatuses.length > 0) {
      where.status = { notIn: filters.excludeStatuses };
    }

    if (filters?.searchQuery) {
      const searchTerm = removeVietnameseTones(
        filters.searchQuery
      ).toLowerCase();
      where.OR = [
        { searchTerms: { contains: searchTerm, mode: 'insensitive' } },
        { name: { contains: searchTerm, mode: 'insensitive' } },
        { location: { contains: searchTerm, mode: 'insensitive' } },
        { venue: { name: { contains: searchTerm, mode: 'insensitive' } } },
        { venue: { address: { contains: searchTerm, mode: 'insensitive' } } },
      ];
    }

    // Build orderBy
    const isStatusSort = filters?.sortBy === 'status';
    const buildOrderBy = ():
      | Prisma.SessionOrderByWithRelationInput
      | Prisma.SessionOrderByWithRelationInput[] => {
      const order = (filters?.sortOrder || 'asc') as Prisma.SortOrder;
      switch (filters?.sortBy) {
        case 'date':
          return { startTime: order };
        case 'created':
          return { createdAt: order };
        case 'price':
          return { feeConfig: { maleFee: order } };
        case 'status':
          // Status sort handled post-fetch (custom priority: IN_PROGRESS -> PREPARING -> FINISHED)
          return { startTime: 'asc' };
        default:
          return { createdAt: 'desc' };
      }
    };

    const [sessions, total] = await Promise.all([
      this.prisma.session.findMany({
        where,
        include: {
          host: {
            select: {
              id: true,
              name: true,
              email: true,
              image: true,
            },
          },
          feeConfig: true,
          _count: {
            select: {
              players: {
                where: {
                  registrationStatus: 'APPROVED',
                },
              },
            },
          },
          courts: {
            orderBy: { courtNumber: 'asc' },
          },
          players: {
            where: { userId: userId },
            select: {
              id: true,
              status: true,
              registrationStatus: true,
              playerNumber: true,
            },
          },
        },
        orderBy: buildOrderBy(),
        // For status sort, fetch all then sort + paginate in JS
        ...(isStatusSort ? {} : { skip, take: limit }),
      }),
      this.prisma.session.count({ where }),
    ]);

    let pageData = sessions;
    if (isStatusSort) {
      // Custom status priority: IN_PROGRESS -> PREPARING -> FINISHED
      const statusPriority: Record<string, number> = {
        IN_PROGRESS: 0,
        PREPARING: 1,
        FINISHED: 2,
      };
      const sorted = [...sessions].sort((a, b) => {
        const orderA = statusPriority[a.status] ?? 3;
        const orderB = statusPriority[b.status] ?? 3;
        if (orderA !== orderB) return orderA - orderB;
        const dateA = a.startTime ? new Date(a.startTime).getTime() : 0;
        const dateB = b.startTime ? new Date(b.startTime).getTime() : 0;
        return dateA - dateB;
      });
      pageData = sorted.slice(skip, skip + limit);
    }

    const favoriteSet = filters?.favoriteOnly
      ? new Set(pageData.map((s) => s.id))
      : await this.favoritesService.isFavoritedMap(
          userId,
          FavoriteType.SESSION,
          pageData.map((s) => s.id)
        );

    return {
      data: pageData.map((s) => ({ ...s, isFavorite: favoriteSet.has(s.id) })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getUserRegistrations(userId: string) {
    if (!userId) {
      throw new BadRequestException('User ID is required');
    }

    // Find all player registrations for the user
    const players = await this.prisma.player.findMany({
      where: {
        userId: userId,
        registrationStatus: {
          in: ['PENDING', 'APPROVED', 'REJECTED'],
        },
      },
      select: {
        id: true,
        sessionId: true,
        registrationStatus: true,
      },
    });

    // Return unique sessions (deduplicate by sessionId)
    const uniqueSessions = Array.from(
      new Map(
        players.map((p) => [
          p.sessionId,
          {
            sessionId: p.sessionId,
            playerId: p.id,
            status: p.registrationStatus,
          },
        ])
      ).values()
    );

    return uniqueSessions;
  }

  async getMyJoinRequests(userId: string, page = 1, limit = 20) {
    if (!userId) {
      throw new BadRequestException('User ID is required');
    }

    const safePage = Number.isFinite(page) ? Math.max(1, page) : 1;
    const safeLimit = Number.isFinite(limit)
      ? Math.min(100, Math.max(1, limit))
      : 20;
    const ownershipWhere: Prisma.PlayerWhereInput = {
      OR: [{ userId }, { createdByUserId: userId }],
      registrationStatus: {
        in: ['PENDING', 'APPROVED', 'REJECTED'],
      },
    };

    const [requestGroups, total] = await Promise.all([
      this.prisma.player.groupBy({
        by: ['sessionId'],
        where: ownershipWhere,
        _max: { createdAt: true },
        orderBy: { _max: { createdAt: 'desc' } },
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.session.count({
        where: { players: { some: ownershipWhere } },
      }),
    ]);

    const sessionIds = requestGroups.map((group) => group.sessionId);
    if (sessionIds.length === 0) {
      return {
        data: [],
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      };
    }

    const sessions = await this.prisma.session.findMany({
      where: { id: { in: sessionIds } },
      select: {
        id: true,
        slug: true,
        name: true,
        startTime: true,
        endTime: true,
        status: true,
        location: true,
        coverPhoto: true,
        images: true,
        venue: {
          select: { id: true, name: true, address: true },
        },
        host: {
          select: { id: true, name: true, image: true },
        },
        players: {
          where: ownershipWhere,
          select: {
            id: true,
            name: true,
            phone: true,
            level: true,
            playerNumber: true,
            registrationStatus: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    const sessionById = new Map(
      sessions.map((session) => [session.id, session])
    );
    const data = requestGroups.flatMap((group) => {
      const session = sessionById.get(group.sessionId);
      if (!session) return [];
      const { players, ...sessionDetails } = session;
      return [
        {
          session: sessionDetails,
          players,
          requestedAt: group._max.createdAt,
        },
      ];
    });

    return {
      data,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(total / safeLimit),
    };
  }

  async withdrawMyJoinRequest(userId: string, sessionId: string) {
    if (!userId || !sessionId) {
      throw new BadRequestException('User ID and session ID are required');
    }

    const pendingPlayers = await this.prisma.player.findMany({
      where: {
        sessionId,
        registrationStatus: 'PENDING',
        OR: [{ userId }, { createdByUserId: userId }],
      },
      select: {
        id: true,
        session: { select: { hostId: true } },
      },
    });

    if (pendingPlayers.length === 0) {
      throw new NotFoundException('No pending join request found');
    }

    const playerIds = pendingPlayers.map((player) => player.id);
    const result = await this.prisma.player.deleteMany({
      where: {
        id: { in: playerIds },
        sessionId,
        registrationStatus: 'PENDING',
        OR: [{ userId }, { createdByUserId: userId }],
      },
    });

    this.sessionsGateway.notifyEvent(
      sessionId,
      SessionEventType.PLAYER_REMOVED,
      { playerIds, withdrawnByUserId: userId }
    );
    const approvers = await this.access.recipients(
      { id: sessionId, hostId: pendingPlayers[0].session.hostId },
      'PLAYERS'
    );
    for (const approverId of approvers) {
      this.sessionsGateway.notifyUser(
        approverId,
        SessionEventType.NOTIFICATION_RECEIVED,
        { sessionId, playerIds, type: 'JOIN_REQUEST_WITHDRAWN' }
      );
    }
    this.notificationsService.syncBadges(approvers);
    void this.notifyApproversWithdrawn(approvers, userId, sessionId);

    return { deleted: result.count };
  }

  private async notifyApproversWithdrawn(
    approvers: string[],
    userId: string,
    sessionId: string
  ) {
    if (approvers.length === 0) return;
    try {
      const [user, session] = await Promise.all([
        this.prisma.user.findUnique({
          where: { id: userId },
          select: { name: true },
        }),
        this.prisma.session.findUnique({
          where: { id: sessionId },
          select: { name: true },
        }),
      ]);
      const playerName = user?.name?.trim() || 'Người chơi';
      const sessionName = session?.name?.trim() || 'Kèo đấu';

      await this.notificationsService.sendPushNotification(approvers, {
        id: `session-withdraw-${sessionId}-${Date.now()}`,
        type: 'SESSION',
        title: 'Người chơi đã hủy đăng ký kèo',
        message: `${playerName} đã hủy yêu cầu tham gia kèo "${sessionName}".`,
        data: {
          action: 'session_registration_withdrawn',
          sessionId,
          sessionName,
          playerName,
        },
      });
    } catch (err: unknown) {
      this.logger.warn(
        `Failed to push withdrawn notification to approvers: ${String(err)}`
      );
    }
  }

  async withdrawMyJoinRequestPlayer(
    userId: string,
    sessionId: string,
    playerId: string
  ) {
    const player = await this.prisma.player.findFirst({
      where: {
        id: playerId,
        sessionId,
        OR: [{ userId }, { createdByUserId: userId }],
      },
      select: {
        registrationStatus: true,
        status: true,
        session: { select: { hostId: true } },
      },
    });

    if (!player) {
      throw new NotFoundException('Join request not found');
    }
    if (player.registrationStatus !== 'PENDING') {
      throw new BadRequestException(
        'Only pending join requests can be withdrawn'
      );
    }
    if (player.status === 'PLAYING') {
      throw new BadRequestException(
        'Cannot withdraw a player who is currently playing'
      );
    }

    const result = await this.prisma.player.deleteMany({
      where: {
        id: playerId,
        sessionId,
        registrationStatus: 'PENDING',
        status: { not: 'PLAYING' },
        OR: [{ userId }, { createdByUserId: userId }],
      },
    });
    if (result.count === 0) {
      throw new BadRequestException(
        'Join request changed. Please refresh and try again'
      );
    }

    this.sessionsGateway.notifyEvent(
      sessionId,
      SessionEventType.PLAYER_REMOVED,
      { playerIds: [playerId], withdrawnByUserId: userId }
    );
    const approvers = await this.access.recipients(
      { id: sessionId, hostId: player.session.hostId },
      'PLAYERS'
    );
    for (const approverId of approvers) {
      this.sessionsGateway.notifyUser(
        approverId,
        SessionEventType.NOTIFICATION_RECEIVED,
        { sessionId, playerIds: [playerId], type: 'JOIN_REQUEST_WITHDRAWN' }
      );
    }
    this.notificationsService.syncBadges(approvers);
    void this.notifyApproversWithdrawn(approvers, userId, sessionId);

    return { deleted: result.count };
  }

  async getMyPlayersForSession(sessionId: string, userId: string) {
    if (!sessionId || !userId) {
      throw new BadRequestException('Session ID and User ID are required');
    }

    // Find all players that the user registered for this session
    // This includes:
    // 1. Players where userId matches (the user themselves)
    // 2. Players where createdByUserId matches (guests they registered)
    const players = await this.prisma.player.findMany({
      where: {
        sessionId: sessionId,
        OR: [{ userId: userId }, { createdByUserId: userId }],
      },
      select: {
        id: true,
        // Lets the app tell the caller's own slot from the guests they added.
        userId: true,
        name: true,
        phone: true,
        level: true,
        gender: true,
        playerNumber: true,
        registrationStatus: true,
        status: true,
        createdAt: true,
      },
      orderBy: {
        createdAt: 'asc',
      },
    });

    return players;
  }
}
