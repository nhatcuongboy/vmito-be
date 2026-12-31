import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ChatConversationStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { StreamChatService } from '../stream-chat.service';
import { ChatAccessService } from './chat-access.service';
import {
  buildChannelId,
  conversationResponse,
  sortedPair,
} from '../chat-conversation.helpers';

/** Opens a direct conversation between two users who both accepted the terms. */
@Injectable()
export class ChatDirectService {
  private readonly logger = new Logger(ChatDirectService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stream: StreamChatService,
    private readonly access: ChatAccessService
  ) {}

  async direct(userId: string, targetUserId: string) {
    await this.access.assertAvailable();
    if (userId === targetUserId)
      throw new BadRequestException('Cannot message yourself');
    const [current, target] = await Promise.all([
      this.access.findChatUser(userId),
      this.access.findChatUser(targetUserId),
    ]);
    if (
      !this.access.hasCurrentConsent(current) ||
      !this.access.hasCurrentConsent(target)
    ) {
      throw new BadRequestException('Both users must be ready for direct chat');
    }
    const [participantAId, participantBId] = sortedPair(userId, targetUserId);
    // Independent reads, so overlap them: this endpoint sits on the critical
    // path of every "Nhắn tin" tap.
    const [, existing] = await Promise.all([
      this.access.assertNotBlocked(userId, targetUserId),
      this.prisma.chatConversation.findUnique({
        where: {
          participantAId_participantBId: { participantAId, participantBId },
        },
      }),
    ]);
    if (
      existing?.status === ChatConversationStatus.DECLINED &&
      existing.recipientId !== userId
    ) {
      throw new ForbiddenException('Recipient declined this conversation');
    }
    if (existing?.status === ChatConversationStatus.ACTIVE) {
      // Re-opening a conversation that already exists: the Stream channel and
      // infrastructure are in place and the row needs no change, so answer
      // now. Refreshing the Stream display names/images is housekeeping that
      // must not hold up the response.
      void Promise.all([
        this.stream.upsertUser(current),
        this.stream.upsertUser(target),
      ]).catch((error: unknown) =>
        this.logger.warn(
          `Stream user refresh failed: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      );
      return conversationResponse(existing);
    }
    await this.stream.ensureInfrastructure();
    await Promise.all([
      this.stream.upsertUser(current),
      this.stream.upsertUser(target),
    ]);
    const channelId =
      existing?.streamChannelId ??
      buildChannelId(participantAId, participantBId);
    if (existing?.status === ChatConversationStatus.PENDING) {
      await this.stream.activateChannel(channelId, [
        participantAId,
        participantBId,
      ]);
    } else {
      await this.stream.createActiveChannel({
        channelId,
        firstUserId: participantAId,
        secondUserId: participantBId,
        createdById: userId,
      });
    }
    const conversation = await this.prisma.chatConversation.upsert({
      where: {
        participantAId_participantBId: { participantAId, participantBId },
      },
      create: {
        participantAId,
        participantBId,
        requesterId: userId,
        recipientId: targetUserId,
        streamChannelId: channelId,
        status: ChatConversationStatus.ACTIVE,
        activatedAt: new Date(),
      },
      update: {
        status: ChatConversationStatus.ACTIVE,
        activatedAt: new Date(),
        declinedAt: null,
        cancelledAt: null,
      },
    });
    return conversationResponse(conversation);
  }
}
