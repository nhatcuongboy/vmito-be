import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionsGateway } from '../sessions.gateway';
import { SessionChangeNotifierService } from './session-change-notifier.service';

/** Deletes sessions together with their players, and tells those affected. */
@Injectable()
export class SessionDeleteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionsGateway: SessionsGateway,
    private readonly changeNotifier: SessionChangeNotifierService
  ) {}

  async bulkDelete(sessionIds: string[], userId?: string, role?: string) {
    if (!sessionIds || sessionIds.length === 0) {
      return { count: 0 };
    }

    // If not admin, verify ownership of all sessions
    if (role !== 'ADMIN') {
      const notOwned = await this.prisma.session.count({
        where: {
          id: { in: sessionIds },
          hostId: { not: userId },
        },
      });
      if (notOwned > 0) {
        throw new ForbiddenException(
          'Not authorized to delete one or more sessions'
        );
      }
    }

    const notifyDeleted = await this.changeNotifier.prepareDeletion(
      sessionIds,
      userId
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.player.deleteMany({ where: { sessionId: { in: sessionIds } } });
      await tx.session.deleteMany({ where: { id: { in: sessionIds } } });
    });
    void notifyDeleted();
    sessionIds.forEach((id) => this.sessionsGateway.markSessionChanged(id));

    return { count: sessionIds.length };
  }

  async remove(id: string, userId?: string, role?: string) {
    const existingSession = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!existingSession) {
      throw new NotFoundException('Session not found');
    }

    // Crawled (vãng lai) sessions are view-only; only admins may remove a bad
    // import manually (the cleanup cron deletes them directly, bypassing this).
    if (existingSession.isCrawled && role !== 'ADMIN') {
      throw new ForbiddenException(
        'Crawled (vãng lai) sessions are view-only and cannot be deleted.'
      );
    }

    // Authorization check: only session owner or admin can delete
    if (role !== 'ADMIN' && existingSession.hostId !== userId) {
      throw new ForbiddenException('Not authorized to delete this session');
    }

    const notifyDeleted = await this.changeNotifier.prepareDeletion(
      [id],
      userId
    );

    // Delete all players related to this session
    await this.prisma.player.deleteMany({
      where: { sessionId: id },
    });

    // Delete session (cascade will delete related courts, matches)
    await this.prisma.session.delete({
      where: { id },
    });

    void notifyDeleted();
    this.sessionsGateway.markSessionChanged(id);

    return { message: 'Session and related players deleted successfully' };
  }
}
