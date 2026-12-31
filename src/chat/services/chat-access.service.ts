import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { FeatureFlagsService } from '../../feature-flags/feature-flags.service';
import { StreamChatService } from '../stream-chat.service';
import { sortedPair } from '../chat-conversation.helpers';

/** Checks every chat use case shares: availability, users, consent and blocks. */
@Injectable()
export class ChatAccessService {
  readonly termsVersion: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly featureFlags: FeatureFlagsService,
    private readonly stream: StreamChatService
  ) {
    this.termsVersion =
      this.config.get<string>('STREAM_CHAT_TERMS_VERSION')?.trim() ||
      '2026-09-13';
  }

  async assertAvailable() {
    const enabled = await this.featureFlags.isEnabled('CHAT_ENABLED');
    if (!enabled) throw new ServiceUnavailableException('Chat is disabled');
    if (!this.stream.isConfigured) {
      throw new ServiceUnavailableException('Chat service is not configured');
    }
  }

  async assertNotBlocked(firstUserId: string, secondUserId: string) {
    if (await this.isBlocked(firstUserId, secondUserId)) {
      throw new ForbiddenException('Chat is unavailable for this user');
    }
  }

  async isBlocked(firstUserId: string, secondUserId: string) {
    return (
      (await this.prisma.chatBlock.count({
        where: {
          OR: [
            { blockerId: firstUserId, blockedId: secondUserId },
            { blockerId: secondUserId, blockedId: firstUserId },
          ],
        },
      })) > 0
    );
  }

  findPair(firstUserId: string, secondUserId: string) {
    const [participantAId, participantBId] = sortedPair(
      firstUserId,
      secondUserId
    );
    return this.prisma.chatConversation.findUnique({
      where: {
        participantAId_participantBId: { participantAId, participantBId },
      },
    });
  }

  async findChatUser(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        image: true,
        email: true,
        chatTermsAcceptedVersion: true,
        chatTermsAcceptedAt: true,
      },
    });
    if (!user || user.email.startsWith('deleted_')) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  hasCurrentConsent(user: {
    chatTermsAcceptedVersion: string | null;
    chatTermsAcceptedAt: Date | null;
  }) {
    return (
      user.chatTermsAcceptedAt != null &&
      user.chatTermsAcceptedVersion === this.termsVersion
    );
  }
}
