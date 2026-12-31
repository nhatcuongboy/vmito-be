import { BadRequestException, HttpException, Injectable } from '@nestjs/common';
import { SessionStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateSessionDto } from '../dto/update-session.dto';
import { SessionLifecycleService } from './session-lifecycle.service';
import { SessionUpdateService } from './session-update.service';

/**
 * Edits or cancels many sessions at once, reporting the ones that failed.
 * Creating many at once lives in SessionBulkService.
 */
@Injectable()
export class SessionBulkEditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly updates: SessionUpdateService,
    private readonly lifecycle: SessionLifecycleService
  ) {}

  /**
   * Applies each item through `update` so bulk edits get exactly the same
   * validation and side effects as a single edit. Deliberately not one
   * transaction: `update` spans several writes and a socket notify, and the
   * client reports which sessions failed rather than rolling all back.
   */
  async bulkUpdate(
    items: { id: string; changes: UpdateSessionDto }[],
    userId: string,
    role?: string
  ) {
    const seen = new Set<string>();
    const updated: Awaited<ReturnType<SessionUpdateService['update']>>[] = [];
    const failed: { id: string; message: string }[] = [];

    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      try {
        const changesTime =
          item.changes.startTime !== undefined ||
          item.changes.endTime !== undefined ||
          item.changes.sessionDuration !== undefined;
        if (changesTime) {
          const existing = await this.prisma.session.findUnique({
            where: { id: item.id },
            select: { status: true },
          });
          if (existing && existing.status !== SessionStatus.PREPARING) {
            throw new BadRequestException(
              'Time can only change before the session starts'
            );
          }
        }
        updated.push(
          await this.updates.update(item.id, item.changes, userId, role)
        );
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        failed.push({ id: item.id, message: error.message });
      }
    }

    return { updated, failed };
  }

  /**
   * Cancels each session through the single-session rules, one at a time, so
   * a session that has already started fails on its own instead of blocking
   * the rest. `updated` mirrors `bulkUpdate`'s shape so clients share a parser.
   */
  async bulkCancel(sessionIds: string[], userId: string, role: string) {
    const seen = new Set<string>();
    const updated: Awaited<ReturnType<SessionLifecycleService['cancel']>>[] =
      [];
    const failed: { id: string; message: string }[] = [];

    for (const id of sessionIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      try {
        updated.push(await this.lifecycle.cancel(id, userId, role));
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        failed.push({ id, message: error.message });
      }
    }

    return { updated, failed };
  }
}
