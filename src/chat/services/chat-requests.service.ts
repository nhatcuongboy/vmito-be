import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ChatConversation,
  ChatConversationStatus,
  NotificationType,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { StreamChatService } from '../stream-chat.service';
import { ChatAccessService } from './chat-access.service';
import { CreateChatRequestDto } from '../dto/chat.dto';
import {
  buildChannelId,
  conversationResponse,
  isUniqueConflict,
  sortedPair,
} from '../chat-conversation.helpers';

/** Chat requests to someone who has not accepted the chat terms yet. */
@Injectable()
export class ChatRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly stream: StreamChatService,
    private readonly access: ChatAccessService
  ) {}

  async getRequests(userId: string) {
    await this.access.assertAvailable();
    const requests = await this.prisma.chatConversation.findMany({
      where: {
        recipientId: userId,
        status: ChatConversationStatus.PENDING,
        initialMessageId: { not: null },
      },
      select: {
        id: true,
        createdAt: true,
        requester: { select: { id: true, name: true, image: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return requests.map((request) => ({
      id: request.id,
      sender: request.requester,
      createdAt: request.createdAt,
    }));
  }

  async createRequest(userId: string, dto: CreateChatRequestDto) {
    await this.access.assertAvailable();
    if (userId === dto.targetUserId) {
      throw new BadRequestException('Cannot message yourself');
    }
    const sender = await this.access.findChatUser(userId);
    if (!this.access.hasCurrentConsent(sender)) {
      throw new ForbiddenException('Accept chat terms before sending messages');
    }
    const recipient = await this.access.findChatUser(dto.targetUserId);
    if (this.access.hasCurrentConsent(recipient)) {
      throw new BadRequestException('Recipient is ready for direct chat');
    }
    await this.access.assertNotBlocked(userId, dto.targetUserId);

    const duplicate = await this.prisma.chatConversation.findUnique({
      where: { idempotencyKey: dto.idempotencyKey },
    });
    if (duplicate) {
      if (
        duplicate.requesterId !== userId ||
        duplicate.recipientId !== dto.targetUserId
      ) {
        throw new ConflictException('Idempotency key is already in use');
      }
      if (
        duplicate.status === ChatConversationStatus.PENDING &&
        !duplicate.initialMessageId
      ) {
        return this.deliverPendingRequest(duplicate, sender, recipient, dto);
      }
      return conversationResponse(duplicate);
    }

    const [participantAId, participantBId] = sortedPair(
      userId,
      dto.targetUserId
    );
    const existing = await this.prisma.chatConversation.findUnique({
      where: {
        participantAId_participantBId: { participantAId, participantBId },
      },
    });
    if (existing?.status === ChatConversationStatus.ACTIVE) {
      throw new ConflictException('Conversation is already active');
    }
    if (existing?.status === ChatConversationStatus.PENDING) {
      throw new ConflictException('A chat request is already pending');
    }
    if (
      existing?.status === ChatConversationStatus.DECLINED &&
      existing.requesterId === userId
    ) {
      throw new ForbiddenException('Recipient declined this chat request');
    }
    const requestsLastDay = await this.prisma.chatConversation.count({
      where: {
        requesterId: userId,
        requestSentAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    });
    if (requestsLastDay >= 5) {
      throw new ForbiddenException('Daily chat request limit reached');
    }

    const channelId = buildChannelId(participantAId, participantBId);
    let reserved: ChatConversation;
    const requestSentAt = new Date();
    try {
      if (!existing) {
        reserved = await this.prisma.chatConversation.create({
          data: {
            participantAId,
            participantBId,
            requesterId: userId,
            recipientId: dto.targetUserId,
            streamChannelId: channelId,
            status: ChatConversationStatus.PENDING,
            idempotencyKey: dto.idempotencyKey,
            requestSentAt,
          },
        });
      } else {
        // Optimistic claim prevents two concurrent requests for the same pair
        // from both reaching Stream and creating two initial messages.
        const claimed = await this.prisma.chatConversation.updateMany({
          where: {
            id: existing.id,
            status: existing.status,
            updatedAt: existing.updatedAt,
          },
          data: {
            requesterId: userId,
            recipientId: dto.targetUserId,
            streamChannelId: channelId,
            status: ChatConversationStatus.PENDING,
            idempotencyKey: dto.idempotencyKey,
            initialMessageId: null,
            requestSentAt,
            activatedAt: null,
            declinedAt: null,
            cancelledAt: null,
            createdAt: requestSentAt,
          },
        });
        if (!claimed.count) {
          throw new ConflictException('Chat request changed concurrently');
        }
        reserved = await this.prisma.chatConversation.findUniqueOrThrow({
          where: { id: existing.id },
        });
      }
    } catch (error) {
      if (isUniqueConflict(error)) {
        const raced = await this.prisma.chatConversation.findUnique({
          where: { idempotencyKey: dto.idempotencyKey },
        });
        if (
          raced?.requesterId === userId &&
          raced.recipientId === dto.targetUserId
        ) {
          if (
            raced.status === ChatConversationStatus.PENDING &&
            !raced.initialMessageId
          ) {
            return this.deliverPendingRequest(raced, sender, recipient, dto);
          }
          return conversationResponse(raced);
        }
        throw new ConflictException('A chat request is already pending');
      }
      throw error;
    }

    return this.deliverPendingRequest(reserved, sender, recipient, dto);
  }

  private async deliverPendingRequest(
    reserved: ChatConversation,
    sender: { id: string; name: string; image: string | null },
    recipient: { id: string; name: string; image: string | null },
    dto: CreateChatRequestDto
  ) {
    try {
      await this.stream.ensureInfrastructure();
      await Promise.all([
        this.stream.upsertUser(sender),
        // Full profile, not just the id: a Stream user with no name makes
        // every client fall back to the raw user id as the channel title,
        // and the recipient only gets a name of their own once they open
        // chat themselves.
        this.stream.upsertUser(recipient),
      ]);
      const result = await this.stream.createPendingChannel({
        channelId: reserved.streamChannelId,
        senderId: sender.id,
        recipientId: recipient.id,
        text: dto.text,
        messageId: dto.idempotencyKey,
      });
      const conversation = await this.prisma.chatConversation.update({
        where: { id: reserved.id },
        data: { initialMessageId: result.messageId },
      });
      await this.notifications.createQueuedForUser(
        recipient.id,
        NotificationType.CHAT,
        'Yêu cầu trò chuyện mới',
        `${sender.name} muốn nhắn tin với bạn`,
        {
          action: 'chat_request',
          requestId: conversation.id,
          senderName: sender.name,
          route: '/chat/requests',
        },
        { dedupeKey: `chat-request:${conversation.id}`, conflictMode: 'ONCE' }
      );
      return conversationResponse(conversation);
    } catch (error) {
      await this.prisma.chatConversation.update({
        where: { id: reserved.id },
        data: {
          status: ChatConversationStatus.CANCELLED,
          cancelledAt: new Date(),
          idempotencyKey: null,
          requestSentAt: null,
          initialMessageId: null,
        },
      });
      try {
        await this.stream.deleteChannel(reserved.streamChannelId);
      } catch {
        // The deterministic channel id lets the next attempt reconcile it.
      }
      throw error;
    }
  }

  /**
   * Activates one pending request the recipient chose to accept.
   *
   * Consent no longer activates anything on its own: a request stays pending
   * until the recipient answers it here or in {@link declineRequest}, so the
   * inbox can show it as an incoming request the way the app does.
   */
  async acceptRequest(userId: string, requestId: string) {
    await this.access.assertAvailable();
    const conversation = await this.findConversation(requestId);
    if (conversation.recipientId !== userId) {
      throw new ForbiddenException('Only the recipient can accept a request');
    }
    if (conversation.status !== ChatConversationStatus.PENDING) {
      return conversationResponse(conversation);
    }
    const recipient = await this.access.findChatUser(userId);
    if (!this.access.hasCurrentConsent(recipient)) {
      throw new ForbiddenException(
        'Accept chat terms before accepting requests'
      );
    }
    // A block raised after the request was sent turns acceptance into a
    // decline — the same resolution reconciliation applies.
    if (
      await this.access.isBlocked(
        conversation.participantAId,
        conversation.participantBId
      )
    ) {
      return this.declineRequest(userId, requestId);
    }

    await this.stream.ensureInfrastructure();
    await this.stream.upsertUser(recipient);
    await this.stream.activateChannel(conversation.streamChannelId, [
      conversation.participantAId,
      conversation.participantBId,
    ]);
    return conversationResponse(
      await this.prisma.chatConversation.update({
        where: { id: requestId },
        data: {
          status: ChatConversationStatus.ACTIVE,
          activatedAt: new Date(),
        },
      })
    );
  }

  async declineRequest(userId: string, requestId: string) {
    const conversation = await this.findConversation(requestId);
    if (conversation.recipientId !== userId) {
      throw new ForbiddenException('Only the recipient can decline a request');
    }
    if (conversation.status !== ChatConversationStatus.PENDING) {
      return conversationResponse(conversation);
    }
    await this.stream.deleteChannel(conversation.streamChannelId);
    return conversationResponse(
      await this.prisma.chatConversation.update({
        where: { id: requestId },
        data: {
          status: ChatConversationStatus.DECLINED,
          declinedAt: new Date(),
          initialMessageId: null,
        },
      })
    );
  }

  async cancelRequest(userId: string, requestId: string) {
    const conversation = await this.findConversation(requestId);
    if (conversation.requesterId !== userId) {
      throw new ForbiddenException('Only the sender can cancel a request');
    }
    if (conversation.status !== ChatConversationStatus.PENDING) {
      return conversationResponse(conversation);
    }
    await this.stream.deleteChannel(conversation.streamChannelId);
    return conversationResponse(
      await this.prisma.chatConversation.update({
        where: { id: requestId },
        data: {
          status: ChatConversationStatus.CANCELLED,
          cancelledAt: new Date(),
          initialMessageId: null,
        },
      })
    );
  }

  private findConversation(id: string) {
    return this.prisma.chatConversation
      .findUnique({ where: { id } })
      .then((value) => {
        if (!value) throw new NotFoundException('Chat request not found');
        return value;
      });
  }
}
