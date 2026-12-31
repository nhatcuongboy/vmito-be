import { BadRequestException, Injectable } from '@nestjs/common';
import { ChatConversationStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { StreamChatService } from '../stream-chat.service';
import { ChatAccessService } from './chat-access.service';

/** Blocks and unblocks another user in chat. */
@Injectable()
export class ChatBlocksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stream: StreamChatService,
    private readonly access: ChatAccessService
  ) {}

  async block(userId: string, targetUserId: string) {
    await this.access.assertAvailable();
    if (userId === targetUserId) {
      throw new BadRequestException('Cannot block yourself');
    }
    const blocker = await this.access.findChatUser(userId);
    await this.access.findChatUser(targetUserId);
    const conversation = await this.access.findPair(userId, targetUserId);

    // Store the safety decision before talking to Stream. A provider outage
    // must never make a user appear unblocked to Vmito REST endpoints.
    await this.prisma.$transaction([
      this.prisma.chatBlock.upsert({
        where: {
          blockerId_blockedId: { blockerId: userId, blockedId: targetUserId },
        },
        create: { blockerId: userId, blockedId: targetUserId },
        update: {},
      }),
      ...(conversation?.status === ChatConversationStatus.PENDING
        ? [
            this.prisma.chatConversation.update({
              where: { id: conversation.id },
              data: {
                status: ChatConversationStatus.DECLINED,
                declinedAt: new Date(),
              },
            }),
          ]
        : []),
    ]);

    // A previously failed cleanup is retried for any non-active channel. The
    // delete adapter treats an already-deleted Stream channel as success.
    if (conversation && conversation.status !== ChatConversationStatus.ACTIVE) {
      await this.stream.deleteChannel(conversation.streamChannelId);
      await this.prisma.chatConversation.updateMany({
        where: { id: conversation.id },
        data: { initialMessageId: null },
      });
    }
    if (this.access.hasCurrentConsent(blocker)) {
      await this.stream.upsertMinimalUser(targetUserId);
      await this.stream.blockUser(userId, targetUserId);
    }
    return { blocked: true };
  }

  async unblock(userId: string, targetUserId: string) {
    const blocker = await this.access.findChatUser(userId);
    if (this.access.hasCurrentConsent(blocker) && this.stream.isConfigured) {
      await this.stream.unblockUser(userId, targetUserId);
    }
    await this.prisma.chatBlock.deleteMany({
      where: { blockerId: userId, blockedId: targetUserId },
    });
    return { blocked: false };
  }
}
