import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Message, Messaging } from 'firebase-admin/messaging';
import { createPushMessaging } from '../notifications/firebase-messaging';

export type LiveActivitySendResult = 'SENT' | 'DEAD' | 'RETRY';

/** The token or the message is refused for good; the same push never works. */
const DEAD_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

/**
 * Separate from PushNotificationsService, which deletes the device row on an
 * invalid token: a dead activity must not cost the player all their push.
 */
@Injectable()
export class LiveActivityPushService {
  private readonly logger = new Logger(LiveActivityPushService.name);
  private readonly messaging?: Messaging;

  constructor(config: ConfigService) {
    this.messaging = createPushMessaging(config, this.logger);
  }

  get isConfigured(): boolean {
    return !!this.messaging;
  }

  /** One result per message, in order. Never throws. */
  async send(messages: Message[]): Promise<LiveActivitySendResult[]> {
    const results: LiveActivitySendResult[] = [];
    // sendEach takes at most 500 messages.
    for (let offset = 0; offset < messages.length; offset += 500) {
      const batch = messages.slice(offset, offset + 500);
      results.push(...(await this.sendBatch(batch)));
    }
    return results;
  }

  private async sendBatch(batch: Message[]): Promise<LiveActivitySendResult[]> {
    if (!this.messaging) return batch.map(() => 'RETRY');
    try {
      const { responses } = await this.messaging.sendEach(batch);
      return responses.map((response) => {
        if (response.success) return 'SENT';
        const code = response.error?.code ?? 'unknown';
        // The code only: FCM error text can quote the token.
        this.logger.warn(`Live Activity push refused: ${code}`);
        return DEAD_CODES.has(code) ? 'DEAD' : 'RETRY';
      });
    } catch (error) {
      const code = (error as { code?: string })?.code ?? 'unknown';
      this.logger.error(`Live Activity push failed: ${code}`);
      return batch.map(() => 'RETRY');
    }
  }
}
