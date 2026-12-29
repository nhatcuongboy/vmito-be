import { Injectable, Logger } from '@nestjs/common';
import { NotificationType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import type { PairDrawResult } from './category-pair-draw.service';

interface DrawContext {
  drawId: string;
  categoryId: string;
  categoryName: string;
  tournamentId: string;
  tournamentName: string;
}

const BATCH_SIZE = 10;

/** "Bạn đánh cặp với …" for a published pair draw. Best effort: never throws. */
@Injectable()
export class PairDrawNotifier {
  private readonly logger = new Logger(PairDrawNotifier.name);

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService
  ) {}

  async announce(ctx: DrawContext): Promise<void> {
    try {
      const recipients = await this.partners(ctx);
      for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
        await Promise.all(
          recipients
            .slice(i, i + BATCH_SIZE)
            .map(({ userId, partnerName }) =>
              this.send(ctx, userId, partnerName)
            )
        );
      }
    } catch (error) {
      this.warn(error);
    }
  }

  /**
   * Partners come from the teams as they are now, not from the draw: the host
   * may have changed a team between applying and publishing.
   */
  private async partners(ctx: DrawContext) {
    const draw = await this.prisma.tournamentDraw.findUniqueOrThrow({
      where: { id: ctx.drawId },
      select: { result: true },
    });
    const { pairs } = draw.result as unknown as PairDrawResult;
    const drawn = new Set(pairs.flatMap((p) => p.players.map((x) => x.id)));
    const registrations = await this.prisma.categoryRegistration.findMany({
      where: {
        categoryId: ctx.categoryId,
        pair: { members: { some: { playerId: { in: [...drawn] } } } },
      },
      select: {
        pair: {
          select: {
            members: {
              select: {
                player: { select: { id: true, name: true, userId: true } },
              },
            },
          },
        },
      },
    });
    return registrations.flatMap(({ pair }) => {
      const members = (pair?.members ?? []).map((member) => member.player);
      return members.flatMap((player) => {
        const partners = members.filter((other) => other.id !== player.id);
        if (!player.userId || !drawn.has(player.id) || !partners.length) {
          return [];
        }
        return {
          userId: player.userId,
          partnerName: partners.map((partner) => partner.name).join(', '),
        };
      });
    });
  }

  private async send(ctx: DrawContext, userId: string, partnerName: string) {
    try {
      await this.notifications.createForUser(
        userId,
        NotificationType.TOURNAMENT,
        'The pairs are drawn',
        `You are playing with ${partnerName} in ${ctx.categoryName}, ${ctx.tournamentName}.`,
        { action: 'tournament_pair_drawn', partnerName, ...ctx },
        // Publishing again after taking it down does not repeat the message.
        { dedupeKey: `tournament_pair_drawn:${ctx.drawId}:${userId}` }
      );
    } catch (error) {
      this.warn(error);
    }
  }

  private warn(error: unknown) {
    this.logger.warn(`Pair draw notification failed: ${String(error)}`);
  }
}
