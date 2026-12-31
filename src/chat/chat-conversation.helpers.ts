import { ChatConversation, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { VMITO_CHANNEL_TYPE } from './stream-chat.service';

/** The pair in the order `participantAId`/`participantBId` are stored. */
export function sortedPair(first: string, second: string): [string, string] {
  return first.localeCompare(second) <= 0 ? [first, second] : [second, first];
}

/** Deterministic, so a retry for the same pair reaches the same channel. */
export function buildChannelId(first: string, second: string) {
  const digest = createHash('sha256')
    .update(`${first}:${second}`)
    .digest('hex')
    .slice(0, 40);
  return `dm_${digest}`;
}

/** The conversation shape every chat endpoint answers with. */
export function conversationResponse(conversation: ChatConversation) {
  return {
    id: conversation.id,
    status: conversation.status,
    channel: {
      type: VMITO_CHANNEL_TYPE,
      id: conversation.streamChannelId,
      cid: `${VMITO_CHANNEL_TYPE}:${conversation.streamChannelId}`,
    },
  };
}

export function isUniqueConflict(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}
