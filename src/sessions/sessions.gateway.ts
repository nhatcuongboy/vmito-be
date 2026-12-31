import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { FavoriteType } from '@prisma/client';
import { Subject } from 'rxjs';

const FAVORITE_REALTIME_TYPES = new Set<FavoriteType>([
  FavoriteType.SESSION,
  FavoriteType.CLUB,
  FavoriteType.CLASS,
  FavoriteType.TOURNAMENT,
]);

type FavoriteTargetRoomPayload = {
  type?: FavoriteType;
  targetId?: string;
};

// Event types for realtime updates
export enum SessionEventType {
  SESSION_UPDATED = 'session_updated',
  PLAYER_CREATED = 'player_created',
  PLAYER_UPDATED = 'player_updated',
  PLAYER_REMOVED = 'player_removed',
  COURT_UPDATED = 'court_updated',
  MATCH_STARTED = 'match_started',
  MATCH_ENDED = 'match_ended',
  PLAYERS_SELECTED = 'players_selected',
  PLAYERS_DESELECTED = 'players_deselected',
  COURT_CALL_CANCELLED = 'court_call_cancelled',
  REGISTRATION_REQUEST = 'registration_request',
  REGISTRATION_STATUS_UPDATED = 'registration_status_updated',
  NOTIFICATION_RECEIVED = 'notification_received',
  POINTS_AWARDED = 'points_awarded',
  FAVORITE_UPDATED = 'favorite_updated',
  POST_LIKE_UPDATED = 'post_like_updated',
  POST_COMMENT_CREATED = 'post_comment_created',
  POST_COMMENT_DELETED = 'post_comment_deleted',
  // Session lifecycle events
  SESSION_START_REMINDER = 'session_start_reminder',
  SESSION_END_WARNING = 'session_end_warning',
  SESSION_OVERTIME = 'session_overtime',
  SESSION_CANCELLED = 'session_cancelled',
  SESSION_STARTED = 'session_started',
  // Co-host events
  SESSION_MANAGER_JOINED = 'session_manager_joined',
  SESSION_MANAGER_CHANGED = 'session_manager_changed',
  // Newsfeed events
  NEW_POST_CREATED = 'new_post_created',
}

/** A session's data changed; `eventType` is absent for silent changes. */
export interface SessionChange {
  sessionId: string;
  eventType?: SessionEventType;
}

@WebSocketGateway({
  cors: {
    origin: '*', // Allow all origins for now
  },
  namespace: '/sessions', // Namespace to separate from other potential gateways
})
export class SessionsGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server!: Server;

  private logger: Logger = new Logger('SessionsGateway');

  /**
   * Every session change, for server-side listeners such as Live Activities.
   * Lets them react without the courts and sessions modules importing them.
   */
  readonly sessionChanged$ = new Subject<SessionChange>();

  constructor(private readonly jwtService: JwtService) {}

  handleConnection(client: Socket) {
    this.logger.log(`Client connected: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    const userId = (client.data as { userId?: string }).userId;
    this.logger.log(
      `Client disconnected: ${client.id}${userId ? ` (user: ${userId})` : ''}`
    );

    // Clean up: leave all user rooms on disconnect
    const currentRooms = Array.from(client.rooms);
    for (const room of currentRooms) {
      if (room.startsWith('user-')) {
        void client.leave(room);
        this.logger.log(
          `Socket ${client.id} auto-left user room ${room} on disconnect`
        );
      }
    }
  }

  @SubscribeMessage('joinSession')
  async handleJoinSession(
    @MessageBody() sessionId: string,
    @ConnectedSocket() client: Socket
  ) {
    const roomName = `session_${sessionId}`;
    await client.join(roomName);
    this.logger.log(`Client ${client.id} joined room ${roomName}`);
    return { event: 'joinedSession', data: { sessionId } };
  }

  @SubscribeMessage('leaveSession')
  async handleLeaveSession(
    @MessageBody() sessionId: string,
    @ConnectedSocket() client: Socket
  ) {
    const roomName = `session_${sessionId}`;
    await client.leave(roomName);
    this.logger.log(`Client ${client.id} left room ${roomName}`);
    return { event: 'leftSession', data: { sessionId } };
  }

  @SubscribeMessage('joinFavoriteTarget')
  async handleJoinFavoriteTarget(
    @MessageBody() data: FavoriteTargetRoomPayload,
    @ConnectedSocket() client: Socket
  ) {
    const roomName = this.getFavoriteTargetRoom(data);
    if (!roomName) return { error: 'Invalid favorite target' };

    await client.join(roomName);
    return {
      event: 'joinedFavoriteTarget',
      data: { type: data.type, targetId: data.targetId },
    };
  }

  @SubscribeMessage('leaveFavoriteTarget')
  async handleLeaveFavoriteTarget(
    @MessageBody() data: FavoriteTargetRoomPayload,
    @ConnectedSocket() client: Socket
  ) {
    const roomName = this.getFavoriteTargetRoom(data);
    if (!roomName) return { error: 'Invalid favorite target' };

    await client.leave(roomName);
    return {
      event: 'leftFavoriteTarget',
      data: { type: data.type, targetId: data.targetId },
    };
  }

  @SubscribeMessage('joinPost')
  async handleJoinPost(
    @MessageBody() postId: string,
    @ConnectedSocket() client: Socket
  ) {
    const roomName = this.getPostRoom(postId);
    if (!roomName) return { error: 'Invalid post' };

    await client.join(roomName);
    return { event: 'joinedPost', data: { postId } };
  }

  @SubscribeMessage('leavePost')
  async handleLeavePost(
    @MessageBody() postId: string,
    @ConnectedSocket() client: Socket
  ) {
    const roomName = this.getPostRoom(postId);
    if (!roomName) return { error: 'Invalid post' };

    await client.leave(roomName);
    return { event: 'leftPost', data: { postId } };
  }

  @SubscribeMessage('join_user_room')
  async handleJoinUserRoom(
    @MessageBody() data: { userId: string },
    @ConnectedSocket() client: Socket
  ) {
    // Extract and verify the token from the socket handshake
    const authToken = (client.handshake.auth as { token?: string }).token;
    const authHeader = client.handshake.headers.authorization;
    const token = (authToken ?? authHeader)?.replace(/^Bearer\s+/i, '');

    if (!token) {
      this.logger.warn(
        `Socket ${client.id} attempted to join user room without auth token`
      );
      return { error: 'Authentication required' };
    }

    let authenticatedUserId: string;
    try {
      const payload = this.jwtService.verify<{ sub: string }>(token);
      authenticatedUserId = payload.sub;
    } catch {
      this.logger.warn(
        `Socket ${client.id} provided an invalid or expired token`
      );
      return { error: 'Invalid or expired token' };
    }

    // Ignore the client-supplied userId; use the authenticated one
    if (data?.userId && data.userId !== authenticatedUserId) {
      this.logger.warn(
        `Socket ${client.id} supplied userId ${data.userId} does not match authenticated userId ${authenticatedUserId}. Using authenticated userId.`
      );
    }

    const roomName = `user-${authenticatedUserId}`;

    // Leave ALL user rooms to prevent leakage
    const currentRooms = Array.from(client.rooms);
    for (const room of currentRooms) {
      if (room.startsWith('user-')) {
        await client.leave(room);
        this.logger.log(`Socket ${client.id} left user room ${room}`);
      }
    }

    // Store verified userId in socket data
    (client.data as { userId?: string }).userId = authenticatedUserId;

    await client.join(roomName);
    this.logger.log(
      `[Socket] User ${authenticatedUserId} joined room ${roomName} (socket: ${client.id})`
    );

    return {
      event: 'joinedUserRoom',
      data: { userId: authenticatedUserId },
    };
  }

  /**
   * Notify all clients in a session about an update (legacy method, kept for backward compatibility)
   */
  notifySessionUpdate(sessionId: string) {
    this.notifyEvent(sessionId, SessionEventType.SESSION_UPDATED);
  }

  /**
   * Notify all clients in a session about a specific event
   * @param sessionId - The session ID
   * @param eventType - The type of event
   * @param payload - Optional additional data to send with the event
   */
  notifyEvent(
    sessionId: string,
    eventType: SessionEventType,
    payload?: Record<string, unknown>
  ) {
    const roomName = `session_${sessionId}`;
    this.server.to(roomName).emit(eventType, { sessionId, ...payload });
    this.sessionChanged$.next({ sessionId, eventType });
    this.logger.log(
      `Notified ${eventType} for session ${sessionId}${payload ? ` with payload: ${JSON.stringify(payload)}` : ''}`
    );
  }

  /** For a change no client is told about, so only the server reacts to it. */
  markSessionChanged(sessionId: string) {
    this.sessionChanged$.next({ sessionId });
  }

  notifyFavoriteUpdate(
    type: FavoriteType,
    targetId: string,
    payload: {
      favoriteCount: number;
      actorId: string;
      isFavorite: boolean;
    }
  ) {
    const roomName = this.getFavoriteTargetRoom({ type, targetId });
    if (!roomName) return;

    this.server.to(roomName).emit(SessionEventType.FAVORITE_UPDATED, {
      type,
      targetId,
      ...payload,
    });
  }

  notifyPostLikeUpdate(
    postId: string,
    payload: {
      likeCount: number;
      actorId: string | null;
      isLiked: boolean;
      source?: 'user' | 'engagement_boost';
    }
  ) {
    const roomName = this.getPostRoom(postId);
    if (!roomName) return;

    this.server.to(roomName).emit(SessionEventType.POST_LIKE_UPDATED, {
      postId,
      ...payload,
    });
  }

  notifyPostCommentCreated(
    postId: string,
    payload: {
      comment: unknown;
      commentCount: number;
      actorId: string;
    }
  ) {
    const roomName = this.getPostRoom(postId);
    if (!roomName) return;

    this.server.to(roomName).emit(SessionEventType.POST_COMMENT_CREATED, {
      postId,
      ...payload,
    });
  }

  notifyPostCommentDeleted(
    postId: string,
    payload: {
      commentId: string;
      commentCount: number;
      actorId: string;
    }
  ) {
    const roomName = this.getPostRoom(postId);
    if (!roomName) return;

    this.server.to(roomName).emit(SessionEventType.POST_COMMENT_DELETED, {
      postId,
      ...payload,
    });
  }

  /**
   * Notify a specific user about an event
   * @param userId - The user ID
   * @param eventType - The type of event
   * @param payload - Optional additional data to send with the event
   */
  notifyUser(
    userId: string,
    eventType: SessionEventType,
    payload?: Record<string, unknown>
  ) {
    if (!userId) {
      this.logger.warn(`[Realtime] Attempted to notify user with empty userId`);
      return;
    }

    const roomName = `user-${userId}`;
    const targetedPayload = { ...(payload ?? {}), userId };

    void this.server
      .in(roomName)
      .fetchSockets()
      .then((sockets) => {
        let validSocketCount = 0;

        for (const socket of sockets) {
          // Verify socket belongs to the target user before emitting.
          if ((socket.data as { userId?: string }).userId === userId) {
            socket.emit(eventType, targetedPayload);
            validSocketCount++;
            continue;
          }

          // Socket in wrong room - force leave and never emit to it.
          this.logger.warn(
            `[Security] Socket ${socket.id} (user: ${(socket.data as { userId?: string }).userId}) found in wrong room ${roomName}. Removing.`
          );
          socket.leave(roomName);
        }

        if (validSocketCount > 0) {
          this.logger.log(
            `[Realtime] Notified user ${userId} of ${eventType} (${validSocketCount} socket(s))`
          );
        }
      })
      .catch((error) => {
        this.logger.error(
          `[Realtime] Failed to notify user ${userId} of ${eventType}`,
          error
        );
      });
  }

  /** Best-effort realtime delivery for a shared notification campaign. */
  notifyAllAuthenticatedUsers(
    eventType: SessionEventType,
    payload: {
      id: string;
      type: string;
      title: string;
      message: string;
      data?: unknown;
      createdAt: Date;
    }
  ) {
    void this.server
      .fetchSockets()
      .then((sockets) => {
        let socketCount = 0;
        for (const socket of sockets) {
          const userId = (socket.data as { userId?: string }).userId;
          if (!userId) continue;
          socket.emit(eventType, {
            id: payload.id,
            userId,
            type: payload.type,
            title: payload.title,
            message: payload.message,
            data: payload.data ?? null,
            isRead: false,
            createdAt: payload.createdAt,
          });
          socketCount++;
        }
        this.logger.log(
          `[Realtime] Broadcast ${payload.id} delivered to ${socketCount} socket(s)`
        );
      })
      .catch((error) => {
        this.logger.error(
          `[Realtime] Failed to deliver broadcast ${payload.id}`,
          error
        );
      });
  }

  /**
   * Notify all authenticated users (except the author) about a new post.
   * Used to increment the newsfeed badge count in real-time.
   * @param postId - The ID of the newly created post
   * @param authorId - The ID of the post author (excluded from notification)
   */
  async notifyNewPostCreated(postId: string, authorId: string) {
    this.logger.log(
      `[Realtime] Starting notification for new post ${postId} by author ${authorId}`
    );

    // Get all connected sockets in the namespace
    const sockets = await this.server.fetchSockets();
    this.logger.log(
      `[Realtime] Found ${sockets.length} total socket(s) in namespace`
    );

    let notifiedCount = 0;

    for (const socket of sockets) {
      const socketUserId = (socket.data as { userId?: string }).userId;

      // Skip if socket has no authenticated user or is the author
      if (!socketUserId) {
        this.logger.debug(
          `[Realtime] Skipping socket ${socket.id} - no authenticated user`
        );
        continue;
      }

      if (socketUserId === authorId) {
        this.logger.debug(
          `[Realtime] Skipping socket ${socket.id} - is the author`
        );
        continue;
      }

      // Emit to this user's socket
      socket.emit(SessionEventType.NEW_POST_CREATED, {
        postId,
        authorId,
        createdAt: new Date().toISOString(),
      });

      this.logger.debug(
        `[Realtime] Notified user ${socketUserId} (socket ${socket.id}) of new post`
      );
      notifiedCount++;
    }

    if (notifiedCount > 0) {
      this.logger.log(
        `[Realtime] Notified ${notifiedCount} user(s) of new post ${postId} by author ${authorId}`
      );
    } else {
      this.logger.warn(
        `[Realtime] No users were notified of new post ${postId} - no connected sockets with authenticated users (except author)`
      );
    }
  }

  private getFavoriteTargetRoom(data: FavoriteTargetRoomPayload) {
    if (
      !data?.type ||
      !FAVORITE_REALTIME_TYPES.has(data.type) ||
      typeof data.targetId !== 'string' ||
      data.targetId.length === 0 ||
      data.targetId.length > 128
    ) {
      return null;
    }

    return `favorite_${data.type}_${data.targetId}`;
  }

  private getPostRoom(postId: unknown) {
    if (
      typeof postId !== 'string' ||
      postId.length === 0 ||
      postId.length > 128
    ) {
      return null;
    }

    return `post_${postId}`;
  }
}
