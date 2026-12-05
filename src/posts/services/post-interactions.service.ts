import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CloudinaryService } from '../../cloudinary/cloudinary.service';
import { CreateCommentDto } from '../dto/create-comment.dto';
import { NewsfeedEngagementBoostService } from '../../newsfeed-engagement-boost/newsfeed-engagement-boost.service';
import { normalizePost } from '../post-normalize.util';
import { PostNotificationsService } from './post-notifications.service';

/** Likes, comments and shares on posts. */
@Injectable()
export class PostInteractionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
    private readonly engagementBoostService: NewsfeedEngagementBoostService,
    private readonly postNotifications: PostNotificationsService
  ) {}

  async toggleLike(postId: string, userId: string) {
    const post = await this.prisma.post.findUnique({ where: { id: postId } });
    if (!post) {
      throw new NotFoundException('Post not found');
    }

    const existingLike = await this.prisma.postLike.findUnique({
      where: {
        postId_userId: { postId, userId },
      },
    });

    if (existingLike) {
      // Unlike
      await this.prisma.postLike.delete({ where: { id: existingLike.id } });
      const realLikeCount = await this.prisma.postLike.count({
        where: { postId },
      });
      const likeCount = await this.engagementBoostService.getDisplayedLikeCount(
        postId,
        realLikeCount
      );
      this.postNotifications.notifyPostLikeUpdate(
        postId,
        userId,
        false,
        likeCount
      );
      return { liked: false, likeCount };
    } else {
      // Like
      await this.prisma.postLike.create({
        data: { postId, userId },
      });
      const realLikeCount = await this.prisma.postLike.count({
        where: { postId },
      });
      const likeCount = await this.engagementBoostService.getDisplayedLikeCount(
        postId,
        realLikeCount
      );
      this.postNotifications.notifyPostLikeUpdate(
        postId,
        userId,
        true,
        likeCount
      );

      if (post.authorId !== userId) {
        // Repeated like/unlike keeps at most one unread notification per actor
        const alreadyNotified =
          await this.postNotifications.hasUnreadLikeNotification(
            post.authorId,
            postId,
            userId
          );
        if (!alreadyNotified) {
          const actor = await this.prisma.user.findUnique({
            where: { id: userId },
            select: { name: true, image: true },
          });
          await this.postNotifications.notifyPostInteraction(
            post,
            userId,
            'post_liked',
            actor?.name || '',
            actor?.image ?? null
          );
        }
      }

      return { liked: true, likeCount };
    }
  }

  /**
   * Who liked a post — author only. Real likes are paged newest first; the
   * engagement-boost likes (at most 9, all from the first ~90 minutes) are
   * appended to the page that holds the last real like, so they read as the
   * oldest entries and `total` matches the displayed like count.
   */
  async getLikes(
    postId: string,
    viewerId: string,
    page = 1,
    limit = 20,
    role?: string
  ) {
    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      select: { authorId: true },
    });
    if (!post) {
      throw new NotFoundException('Post not found');
    }
    if (post.authorId !== viewerId && role !== 'ADMIN') {
      throw new ForbiddenException(
        'Only the author or an admin can view post likes'
      );
    }

    const skip = (page - 1) * limit;
    const [likes, realTotal, virtualLikers] = await Promise.all([
      this.prisma.postLike.findMany({
        where: { postId },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: { select: { id: true, name: true, image: true } },
        },
      }),
      this.prisma.postLike.count({ where: { postId } }),
      this.engagementBoostService.getVirtualLikers(postId),
    ]);

    const hasMore = skip + likes.length < realTotal;
    const isLastRealPage = !hasMore && (likes.length > 0 || skip === 0);
    return {
      likes: [
        ...likes.map((like) => ({
          id: like.user.id,
          name: like.user.name,
          image: like.user.image,
          isVirtual: false,
        })),
        ...(isLastRealPage ? virtualLikers : []),
      ],
      total: realTotal + virtualLikers.length,
      page,
      limit,
      hasMore,
    };
  }

  async createComment(
    postId: string,
    userId: string,
    createCommentDto: CreateCommentDto
  ) {
    const post = await this.prisma.post.findUnique({ where: { id: postId } });
    if (!post) {
      throw new NotFoundException('Post not found');
    }

    const comment = await this.prisma.postComment.create({
      data: {
        postId,
        userId,
        content: createCommentDto.content,
      },
      include: {
        user: {
          select: { id: true, name: true, image: true },
        },
      },
    });

    const commentCount = await this.prisma.postComment.count({
      where: { postId },
    });
    this.postNotifications.notifyPostCommentCreated(
      postId,
      comment,
      commentCount,
      userId
    );

    await this.postNotifications.notifyPostInteraction(
      post,
      userId,
      'post_commented',
      comment.user.name || '',
      comment.user.image,
      { commentId: comment.id }
    );

    void this.postNotifications.notifyCommentReplies(
      post.id,
      userId,
      post.authorId,
      comment
    );

    return comment;
  }

  async getComments(postId: string, page = 1, limit = 20) {
    const skip = (page - 1) * limit;
    const [comments, total] = await Promise.all([
      this.prisma.postComment.findMany({
        where: { postId },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: { id: true, name: true, image: true },
          },
        },
      }),
      this.prisma.postComment.count({ where: { postId } }),
    ]);

    return {
      comments,
      total,
      page,
      limit,
      hasMore: skip + comments.length < total,
    };
  }

  async deleteComment(commentId: string, userId: string) {
    const comment = await this.prisma.postComment.findUnique({
      where: { id: commentId },
    });
    if (!comment) {
      throw new NotFoundException('Comment not found');
    }
    if (comment.userId !== userId) {
      throw new ForbiddenException('You can only delete your own comments');
    }

    // Delete image from Cloudinary if exists
    if (comment.imagePublicId) {
      await this.cloudinary.deleteImage(comment.imagePublicId).catch(() => {});
    }

    await this.prisma.postComment.delete({ where: { id: commentId } });
    const commentCount = await this.prisma.postComment.count({
      where: { postId: comment.postId },
    });
    this.postNotifications.notifyPostCommentDeleted(
      comment.postId,
      commentId,
      commentCount,
      userId
    );
    return { message: 'Comment deleted successfully' };
  }

  async sharePost(postId: string, userId: string) {
    const originalPost = await this.prisma.post.findUnique({
      where: { id: postId },
    });
    if (!originalPost) {
      throw new NotFoundException('Post not found');
    }

    // Check if user already shared this post
    const existingShare = await this.prisma.postShare.findUnique({
      where: {
        postId_userId: { postId, userId },
      },
    });

    if (existingShare) {
      throw new BadRequestException('You have already shared this post');
    }

    // Create share record
    await this.prisma.postShare.create({
      data: { postId, userId },
    });

    const engagementBoost = await this.engagementBoostService.buildCreateData();

    // Create new post as repost
    const sharedPost = await this.prisma.post.create({
      data: {
        content: '', // Empty content for pure repost
        authorId: userId,
        originalPostId: postId,
        engagementBoost: engagementBoost
          ? { create: engagementBoost }
          : undefined,
      },
      include: {
        author: {
          select: { id: true, name: true, image: true },
        },
        images: { orderBy: { order: 'asc' } },
        originalPost: {
          include: {
            author: {
              select: { id: true, name: true, image: true },
            },
            images: { orderBy: { order: 'asc' } },
            _count: {
              select: { likes: true, comments: true, shares: true },
            },
            engagementBoost: { select: { currentCount: true } },
          },
        },
        _count: {
          select: { likes: true, comments: true, shares: true },
        },
        engagementBoost: { select: { currentCount: true } },
      },
    });

    return normalizePost(sharedPost, userId);
  }
}
