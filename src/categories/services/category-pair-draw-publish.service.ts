import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CategoryAccessService } from './category-access.service';
import {
  PAIR_DRAW_INCLUDE,
  type PairDrawResponse,
  type PairDrawResult,
  toPairDrawResponse,
} from './category-pair-draw.service';
import { PairDrawNotifier } from './pair-draw.notifier';

/** What anyone may see of a player: not their level or gender. */
interface PublicPlayer {
  id: string;
  name: string;
  image: string | null;
}

export interface PublishedPairDraw {
  id: string;
  categoryId: string;
  categoryName: string;
  strategy: string;
  attempt: number;
  createdBy: { id: string; name: string } | null;
  appliedAt: Date | null;
  publishedAt: Date | null;
  pairs: { players: PublicPlayer[] }[];
  unpaired: PublicPlayer[];
}

/**
 * Announcing an applied pair draw: it appears on the tournament's public
 * results page and each player hears who their partner is.
 */
@Injectable()
export class CategoryPairDrawPublishService {
  constructor(
    private prisma: PrismaService,
    private categoryAccess: CategoryAccessService,
    private notifier: PairDrawNotifier
  ) {}

  async publish(
    categoryId: string,
    drawId: string,
    userId: string,
    role?: string
  ): Promise<PairDrawResponse> {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );
    const draw = await this.findDraw(categoryId, drawId);
    if (draw.status !== 'APPLIED') {
      throw new ConflictException({
        code: 'PAIR_DRAW_NOT_APPLIED',
        message: 'Apply the draw before publishing it',
      });
    }
    const tournament = await this.prisma.tournament.findUniqueOrThrow({
      where: { id: category.tournamentId },
      select: { id: true, name: true, isPublished: true },
    });
    if (!tournament.isPublished) {
      throw new BadRequestException({
        code: 'PAIR_DRAW_TOURNAMENT_UNPUBLISHED',
        message: 'Publish the tournament first',
      });
    }

    // Conditional, so that two hosts publishing at once announce it once.
    const { count } = await this.prisma.tournamentDraw.updateMany({
      where: { id: drawId, publishedAt: null },
      data: { publishedAt: new Date() },
    });
    if (count > 0) {
      // Not awaited: a large draw means hundreds of pushes.
      void this.notifier.announce({
        drawId,
        categoryId,
        categoryName: category.name,
        tournamentId: tournament.id,
        tournamentName: tournament.name,
      });
    }
    return toPairDrawResponse(await this.findDraw(categoryId, drawId));
  }

  /** Takes the draw off the public page. Sent notifications stay sent. */
  async unpublish(
    categoryId: string,
    drawId: string,
    userId: string,
    role?: string
  ): Promise<PairDrawResponse> {
    await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );
    await this.findDraw(categoryId, drawId);
    const draw = await this.prisma.tournamentDraw.update({
      where: { id: drawId },
      data: { publishedAt: null },
      include: PAIR_DRAW_INCLUDE,
    });
    return toPairDrawResponse(draw);
  }

  /** Public: published draws of a published tournament, newest first. */
  async listPublished(tournamentId: string): Promise<PublishedPairDraw[]> {
    const draws = await this.prisma.tournamentDraw.findMany({
      where: {
        tournamentId,
        type: 'PAIR',
        publishedAt: { not: null },
        tournament: { isPublished: true },
      },
      include: { ...PAIR_DRAW_INCLUDE, category: { select: { name: true } } },
      orderBy: { publishedAt: 'desc' },
    });
    return draws.map((draw) => {
      const { pairs, unpaired } = draw.result as unknown as PairDrawResult;
      const { strategy } = draw.config as { strategy: string };
      return {
        id: draw.id,
        categoryId: draw.categoryId ?? '',
        categoryName: draw.category?.name ?? '',
        strategy,
        attempt: draw.attempt,
        createdBy: draw.createdBy,
        appliedAt: draw.appliedAt,
        publishedAt: draw.publishedAt,
        pairs: pairs.map((pair) => ({ players: pair.players.map(toPublic) })),
        unpaired: unpaired.map(toPublic),
      };
    });
  }

  private async findDraw(categoryId: string, drawId: string) {
    const draw = await this.prisma.tournamentDraw.findFirst({
      where: { id: drawId, categoryId, type: 'PAIR' },
      include: PAIR_DRAW_INCLUDE,
    });
    if (!draw) {
      throw new NotFoundException({
        code: 'PAIR_DRAW_NOT_FOUND',
        message: 'Draw not found',
      });
    }
    return draw;
  }
}

function toPublic({ id, name, image }: PublicPlayer): PublicPlayer {
  return { id, name, image };
}
