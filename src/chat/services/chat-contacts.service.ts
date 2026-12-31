import { Injectable } from '@nestjs/common';
import { ChatConversationStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { FeatureFlagsService } from '../../feature-flags/feature-flags.service';
import { StreamChatService } from '../stream-chat.service';
import { UserSuggestionsService } from '../../users/services/user-suggestions.service';
import { ChatAccessService } from './chat-access.service';
import { ChatContactsQueryDto } from '../dto/chat.dto';

export type ChatMode = 'DIRECT' | 'REQUEST' | 'UNAVAILABLE';

/** Who a user can message, and how. */
@Injectable()
export class ChatContactsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly featureFlags: FeatureFlagsService,
    private readonly stream: StreamChatService,
    private readonly userSuggestions: UserSuggestionsService,
    private readonly access: ChatAccessService
  ) {}

  async findContacts(userId: string, query: ChatContactsQueryDto) {
    await this.access.assertAvailable();
    const skip = (query.page - 1) * query.limit;
    const normalized = query.search.toLowerCase();
    const where: Prisma.UserWhereInput = {
      id: { not: userId },
      NOT: { email: { startsWith: 'deleted_' } },
      OR: [
        { name: { contains: query.search, mode: 'insensitive' } },
        { searchTerms: { contains: normalized, mode: 'insensitive' } },
      ],
    };
    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          image: true,
          level: true,
          chatTermsAcceptedVersion: true,
          chatTermsAcceptedAt: true,
        },
        orderBy: { name: 'asc' },
        skip,
        take: query.limit,
      }),
      this.prisma.user.count({ where }),
    ]);
    const targets = await Promise.all(
      users.map((user) => this.resolveTarget(userId, user.id, user))
    );
    return {
      data: users.map((user, index) => ({
        id: user.id,
        name: user.name,
        image: user.image,
        // Added for the app's row subtitle: two "An Le" otherwise look alike.
        level: user.level,
        chatMode: targets[index].mode,
        pendingChannelId: targets[index].pendingChannelId,
      })),
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  /**
   * `GET /chat/suggestions`. Reuses the player-search tiers
   * (`UserSuggestionsService`) and resolves each one's chat mode, dropping
   * anyone who cannot be messaged and anyone the viewer already has a
   * conversation with — those are already under "Gần đây" in the app.
   */
  async suggestContacts(userId: string, limit: number) {
    await this.access.assertAvailable();
    const [suggestions, pairs] = await Promise.all([
      // Over-fetch: existing chats and unavailable users are dropped below.
      this.userSuggestions.suggest(userId, limit * 3),
      this.prisma.chatConversation.findMany({
        where: {
          OR: [{ participantAId: userId }, { participantBId: userId }],
          status: {
            in: [ChatConversationStatus.ACTIVE, ChatConversationStatus.PENDING],
          },
        },
        select: { participantAId: true, participantBId: true },
      }),
    ]);
    const talkingTo = new Set(
      pairs.map((pair) =>
        pair.participantAId === userId
          ? pair.participantBId
          : pair.participantAId
      )
    );
    const candidates = suggestions.filter((s) => !talkingTo.has(s.id));
    const users = await this.prisma.user.findMany({
      where: { id: { in: candidates.map((c) => c.id) } },
      select: {
        id: true,
        chatTermsAcceptedVersion: true,
        chatTermsAcceptedAt: true,
      },
    });
    const terms = new Map(users.map((user) => [user.id, user]));
    const targets = await Promise.all(
      candidates.map((c) => this.resolveTarget(userId, c.id, terms.get(c.id)))
    );
    return candidates
      .map((candidate, index) => ({
        ...candidate,
        chatMode: targets[index].mode,
        pendingChannelId: targets[index].pendingChannelId,
      }))
      .filter((contact) => contact.chatMode !== 'UNAVAILABLE')
      .slice(0, limit);
  }

  async getPublicChatMode(viewerId: string | undefined, targetUserId: string) {
    const { mode } = await this.getPublicChatTarget(viewerId, targetUserId);
    return mode;
  }

  /**
   * The public-profile view of {@link resolveTarget}: the mode plus the
   * pending request the viewer already sent this user, so the profile's
   * message CTA can reopen it rather than start a second one.
   */
  async getPublicChatTarget(
    viewerId: string | undefined,
    targetUserId: string
  ): Promise<{ mode: ChatMode; pendingChannelId: string | null }> {
    if (!viewerId || viewerId === targetUserId) {
      return { mode: 'UNAVAILABLE', pendingChannelId: null };
    }
    if (
      !(await this.featureFlags.isEnabled('CHAT_ENABLED')) ||
      !this.stream.isConfigured
    ) {
      return { mode: 'UNAVAILABLE', pendingChannelId: null };
    }
    const target = await this.access.findChatUser(targetUserId);
    return this.resolveTarget(viewerId, targetUserId, target);
  }

  /**
   * How the viewer can reach this target, and the conversation they already
   * opened with them, if any.
   *
   * `pendingChannelId` is set only for a request the *viewer* sent: that
   * channel exists and they can read it (`PENDING_SENDER_ROLE`), so clients
   * send them back to it instead of composing a second request that
   * `ChatRequestsService.createRequest` would reject as a conflict. A request pointed *at*
   * the viewer stays out of it — they answer that one through
   * `ChatRequestsService.acceptRequest`, and until then Stream grants them nothing.
   */
  private async resolveTarget(
    viewerId: string,
    targetUserId: string,
    target?: {
      chatTermsAcceptedVersion: string | null;
      chatTermsAcceptedAt: Date | null;
    }
  ): Promise<{ mode: ChatMode; pendingChannelId: string | null }> {
    if (await this.access.isBlocked(viewerId, targetUserId)) {
      return { mode: 'UNAVAILABLE', pendingChannelId: null };
    }
    const pair = await this.access.findPair(viewerId, targetUserId);
    if (
      pair?.status === ChatConversationStatus.DECLINED &&
      pair.requesterId === viewerId
    ) {
      return { mode: 'UNAVAILABLE', pendingChannelId: null };
    }
    if (pair?.status === ChatConversationStatus.ACTIVE) {
      return { mode: 'DIRECT', pendingChannelId: null };
    }
    const pendingChannelId =
      pair?.status === ChatConversationStatus.PENDING &&
      pair.requesterId === viewerId &&
      pair.initialMessageId
        ? pair.streamChannelId
        : null;
    const resolvedTarget =
      target ?? (await this.access.findChatUser(targetUserId));
    return {
      mode: this.access.hasCurrentConsent(resolvedTarget)
        ? 'DIRECT'
        : 'REQUEST',
      pendingChannelId,
    };
  }
}
