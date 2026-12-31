import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ChatConversationStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { FeatureFlagsService } from '../../feature-flags/feature-flags.service';
import { StreamChatService } from '../stream-chat.service';
import { ChatAccessService } from './chat-access.service';

/** Opens chat for a user: credentials, consent, and data deletion. */
@Injectable()
export class ChatSessionService {
  private readonly logger = new Logger(ChatSessionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly featureFlags: FeatureFlagsService,
    private readonly stream: StreamChatService,
    private readonly access: ChatAccessService
  ) {}

  async getSession(userId: string) {
    const [enabledByFlag, user, pendingRequestCount] = await Promise.all([
      this.featureFlags.isEnabled('CHAT_ENABLED'),
      this.access.findChatUser(userId),
      this.prisma.chatConversation.count({
        where: {
          recipientId: userId,
          status: ChatConversationStatus.PENDING,
          initialMessageId: { not: null },
        },
      }),
    ]);
    const enabled = enabledByFlag && this.stream.isConfigured;
    const consented = this.access.hasCurrentConsent(user);
    const base = {
      enabled,
      termsVersion: this.access.termsVersion,
      consented,
      pendingRequestCount,
    };
    if (!enabled || !consented) return base;

    await this.stream.ensureInfrastructure();
    await this.reconcileBlocksFor(userId);
    await this.reconcileBlockedPendingFor(userId);
    await this.stream.upsertUser(user);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    return {
      ...base,
      // Requests survive consent now, so the count stays truthful — the app
      // renders them as an inbox section to accept or decline one by one.
      pendingRequestCount: await this.prisma.chatConversation.count({
        where: {
          recipientId: userId,
          status: ChatConversationStatus.PENDING,
          initialMessageId: { not: null },
        },
      }),
      apiKey: this.stream.key,
      token: this.stream.createToken(userId, expiresAt),
      expiresAt: expiresAt.toISOString(),
    };
  }

  async acceptTerms(userId: string, termsVersion: string) {
    await this.access.assertAvailable();
    if (termsVersion !== this.access.termsVersion) {
      throw new BadRequestException('Chat terms version is no longer current');
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        chatTermsAcceptedVersion: this.access.termsVersion,
        chatTermsAcceptedAt: new Date(),
      },
    });
    // Consent opens chat; it does not answer anyone's request. `activatedCount`
    // stays in the payload for the clients that read it, always zero now.
    await this.reconcileBlockedPendingFor(userId);
    return { ...(await this.getSession(userId)), activatedCount: 0 };
  }

  async deleteUserData(userId: string) {
    const [conversationCount, blockCount, user] = await Promise.all([
      this.prisma.chatConversation.count({
        where: { OR: [{ participantAId: userId }, { participantBId: userId }] },
      }),
      this.prisma.chatBlock.count({
        where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { chatTermsAcceptedAt: true },
      }),
    ]);
    if (
      conversationCount === 0 &&
      blockCount === 0 &&
      !user?.chatTermsAcceptedAt
    ) {
      return;
    }
    if (!this.stream.isConfigured) {
      throw new ServiceUnavailableException(
        'Chat data cannot be deleted while Stream is not configured'
      );
    }
    await this.stream.deleteUserData(userId);
  }

  /**
   * Resolves pending requests a block has made unanswerable.
   *
   * Acceptance itself is explicit — see `ChatRequestsService.acceptRequest`. This only
   * clears requests whose participants blocked each other after the request
   * was sent, so a blocked pair never keeps a live invitation between them.
   */
  private async reconcileBlockedPendingFor(userId: string) {
    const pending = await this.prisma.chatConversation.findMany({
      where: {
        recipientId: userId,
        status: ChatConversationStatus.PENDING,
        initialMessageId: { not: null },
      },
    });
    let declinedCount = 0;
    for (const conversation of pending) {
      const blocked = await this.access.isBlocked(
        conversation.participantAId,
        conversation.participantBId
      );
      if (!blocked) continue;

      await this.stream.deleteChannel(conversation.streamChannelId);
      await this.prisma.chatConversation.update({
        where: { id: conversation.id },
        data: {
          status: ChatConversationStatus.DECLINED,
          declinedAt: new Date(),
          initialMessageId: null,
        },
      });
      declinedCount++;
    }
    return declinedCount;
  }

  /**
   * Blocks can be created before consent. Mirror every local block involving
   * this user before issuing a Stream token so SDK access cannot bypass the
   * local source of truth.
   */
  private async reconcileBlocksFor(userId: string) {
    const blocks = await this.prisma.chatBlock.findMany({
      where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
      select: { blockerId: true, blockedId: true },
    });
    for (const block of blocks) {
      try {
        await Promise.all([
          this.stream.upsertMinimalUser(block.blockerId),
          this.stream.upsertMinimalUser(block.blockedId),
        ]);
        await this.stream.blockUser(block.blockerId, block.blockedId);
      } catch (error) {
        this.logger.error(
          `Could not reconcile chat block ${block.blockerId}:${block.blockedId}`
        );
        throw error;
      }
    }
  }
}
