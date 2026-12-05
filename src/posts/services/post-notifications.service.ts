import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { SessionsGateway } from '../../sessions/sessions.gateway';

/** Notifications and realtime events for likes, comments and replies on posts. */
@Injectable()
export class PostNotificationsService {
  private readonly logger = new Logger(PostNotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly sessionsGateway: SessionsGateway
  ) {}

  async notifyPostInteraction(
    post: { id: string; authorId: string },
    actorId: string,
    action: 'post_liked' | 'post_commented',
    actorName: string,
    actorAvatar: string | null = null,
    extraData: Record<string, string> = {}
  ) {
    if (post.authorId === actorId) return;

    try {
      await this.notificationsService.createForUser(
        post.authorId,
        'POST',
        action,
        actorName,
        {
          postId: post.id,
          actorId,
          actorName,
          actorAvatar,
          action,
          ...extraData,
        },
        {
          dedupeKey:
            action === 'post_liked'
              ? `post:${post.id}:like:${actorId}`
              : `post:${post.id}:comment:${extraData.commentId}`,
          conflictMode: 'ONCE',
        }
      );
    } catch (error) {
      this.logger.warn(
        `Failed to send ${action} notification for post ${post.id}: ${error}`
      );
    }
  }

  async hasUnreadLikeNotification(
    ownerId: string,
    postId: string,
    actorId: string
  ) {
    const existing = await this.prisma.notification.findFirst({
      where: {
        userId: ownerId,
        type: 'POST',
        isRead: false,
        AND: [
          { data: { path: ['postId'], equals: postId } },
          { data: { path: ['actorId'], equals: actorId } },
          { data: { path: ['action'], equals: 'post_liked' } },
        ],
      },
      select: { id: true },
    });
    return Boolean(existing);
  }

  notifyPostLikeUpdate(
    postId: string,
    actorId: string,
    isLiked: boolean,
    likeCount: number,
    source: 'user' | 'engagement_boost' = 'user'
  ) {
    try {
      this.sessionsGateway.notifyPostLikeUpdate(postId, {
        actorId,
        isLiked,
        likeCount,
        source,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to emit post like update ${postId}: ${String(error)}`
      );
    }
  }

  notifyPostCommentCreated(
    postId: string,
    comment: unknown,
    commentCount: number,
    actorId: string
  ) {
    try {
      this.sessionsGateway.notifyPostCommentCreated(postId, {
        comment,
        commentCount,
        actorId,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to emit post comment created ${postId}: ${String(error)}`
      );
    }
  }

  notifyPostCommentDeleted(
    postId: string,
    commentId: string,
    commentCount: number,
    actorId: string
  ) {
    try {
      this.sessionsGateway.notifyPostCommentDeleted(postId, {
        commentId,
        commentCount,
        actorId,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to emit post comment deleted ${postId}: ${String(error)}`
      );
    }
  }

  async notifyCommentReplies(
    postId: string,
    actorId: string,
    postAuthorId: string,
    comment: { id: string; user: { name: string | null; image: string | null } }
  ) {
    try {
      const otherCommenters = await this.prisma.postComment.findMany({
        where: {
          postId,
          userId: { notIn: [actorId, postAuthorId] },
        },
        distinct: ['userId'],
        select: { userId: true },
      });

      const actorName = comment.user.name || 'Ai đó';
      for (const commenter of otherCommenters) {
        void this.notificationsService
          .createForUser(
            commenter.userId,
            'POST',
            'Bình luận mới',
            `${actorName} cũng đã bình luận về bài viết.`,
            {
              action: 'post_comment_reply',
              postId,
              actorId,
              actorName,
              actorAvatar: comment.user.image,
              commentId: comment.id,
            },
            {
              dedupeKey: `post:${postId}:reply:${comment.id}:${commenter.userId}`,
              conflictMode: 'ONCE',
            }
          )
          .catch((err: unknown) => {
            this.logger.warn(
              `Failed to notify commenter ${commenter.userId} of reply: ${String(err)}`
            );
          });
      }
    } catch (err: unknown) {
      this.logger.warn(
        `Failed to query comment replies for post ${postId}: ${String(err)}`
      );
    }
  }
}
