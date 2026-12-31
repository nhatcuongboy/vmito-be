import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Category, CategoryType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreatePairDrawDto } from '../dto/create-pair-draw.dto';
import { CategoryAccessService } from './category-access.service';
import { canPlayMixed, drawPairs, PairDrawStrategy } from './pair-draw';

const PLAYER_SELECT = {
  id: true,
  name: true,
  image: true,
  gender: true,
  level: true,
} satisfies Prisma.TournamentPlayerSelect;

export const PAIR_DRAW_INCLUDE = {
  createdBy: { select: { id: true, name: true } },
} satisfies Prisma.TournamentDrawInclude;

const playersChanged = () =>
  new ConflictException({
    code: 'PAIR_DRAW_PLAYERS_CHANGED',
    message:
      'Some players left the tournament or already have a team in this category',
  });

type PlayerSnapshot = Prisma.TournamentPlayerGetPayload<{
  select: typeof PLAYER_SELECT;
}>;
type DrawRow = Prisma.TournamentDrawGetPayload<{
  include: typeof PAIR_DRAW_INCLUDE;
}>;

export interface PairDrawResult {
  pairs: { players: PlayerSnapshot[] }[];
  unpaired: PlayerSnapshot[];
}

export interface PairDrawResponse extends PairDrawResult {
  id: string;
  status: string;
  strategy: PairDrawStrategy;
  /** How many draws it took, counted from the last applied one. */
  attempt: number;
  createdBy: { id: string; name: string } | null;
  createdAt: Date;
  appliedAt: Date | null;
  publishedAt: Date | null;
}

const HISTORY_LIMIT = 20;

export function toPairDrawResponse(draw: DrawRow): PairDrawResponse {
  const { pairs, unpaired } = draw.result as unknown as PairDrawResult;
  const { strategy } = draw.config as { strategy: PairDrawStrategy };
  return {
    id: draw.id,
    status: draw.status,
    strategy,
    attempt: draw.attempt,
    createdBy: draw.createdBy,
    createdAt: draw.createdAt,
    appliedAt: draw.appliedAt,
    publishedAt: draw.publishedAt,
    pairs,
    unpaired,
  };
}

/**
 * "Trộn cặp": draws doubles pairs on the server, holds the outcome as a draft,
 * and turns the draft into teams once the host applies it. Existing teams are
 * never touched.
 */
@Injectable()
export class CategoryPairDrawService {
  constructor(
    private prisma: PrismaService,
    private categoryAccess: CategoryAccessService
  ) {}

  /** Applied draws, newest first. */
  async getHistory(
    categoryId: string,
    userId: string,
    role?: string
  ): Promise<PairDrawResponse[]> {
    await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );
    const draws = await this.prisma.tournamentDraw.findMany({
      where: { categoryId, type: 'PAIR', status: 'APPLIED' },
      include: PAIR_DRAW_INCLUDE,
      orderBy: { appliedAt: 'desc' },
      take: HISTORY_LIMIT,
    });
    return draws.map((draw) => toPairDrawResponse(draw));
  }

  /**
   * Draw and store a draft, replacing the category's previous one. `attempt`
   * carries over from the replaced draft, so redrawing until the outcome suits
   * someone stays visible on the applied record.
   */
  async createDraw(
    categoryId: string,
    dto: CreatePairDrawDto,
    userId: string,
    role?: string
  ): Promise<PairDrawResponse> {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'PARTICIPANTS'
    );
    const players = await this.assertDrawable(
      this.prisma,
      category,
      dto.playerIds
    );
    const strategy = dto.strategy ?? 'BALANCED';
    const mixed = category.type === CategoryType.MIXED_DOUBLE;
    if (mixed) this.assertGenders(players);

    const { pairs, unpaired } = drawPairs(players, { strategy, mixed });
    if (pairs.length === 0) {
      throw new BadRequestException({
        code: 'PAIR_DRAW_NOT_ENOUGH_PLAYERS',
        message: mixed
          ? 'A mixed draw needs at least one man and one woman'
          : 'At least two players are needed',
      });
    }
    const result: PairDrawResult = {
      pairs: pairs.map((pair) => ({ players: pair })),
      unpaired,
    };

    return this.prisma.$transaction(async (tx) => {
      const draft = { categoryId, type: 'PAIR', status: 'DRAFT' } as const;
      const previous = await tx.tournamentDraw.aggregate({
        where: draft,
        _max: { attempt: true },
      });
      await tx.tournamentDraw.deleteMany({ where: draft });
      const created = await tx.tournamentDraw.create({
        data: {
          ...draft,
          tournamentId: category.tournamentId,
          config: { strategy, playerIds: dto.playerIds },
          result: result as unknown as Prisma.InputJsonValue,
          attempt: (previous._max.attempt ?? 0) + 1,
          createdById: userId,
        },
        include: PAIR_DRAW_INCLUDE,
      });
      return toPairDrawResponse(created);
    });
  }

  /** Create one team per drawn pair. All or nothing. */
  async applyDraw(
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

    return this.prisma.$transaction(
      async (tx) => {
        // Serialises applies on one category: a second one waits here, then
        // sees the first one's teams in assertDrawable.
        await tx.$queryRaw`SELECT id FROM categories WHERE id = ${categoryId} FOR UPDATE`;
        const draw = await tx.tournamentDraw.findFirst({
          where: { id: drawId, categoryId, type: 'PAIR' },
        });
        if (!draw) {
          throw new NotFoundException({
            code: 'PAIR_DRAW_NOT_FOUND',
            message: 'This draw was replaced by a newer one',
          });
        }
        if (draw.status !== 'DRAFT') {
          throw new ConflictException({
            code: 'PAIR_DRAW_ALREADY_APPLIED',
            message: 'This draw was already applied',
          });
        }

        const { pairs } = draw.result as unknown as PairDrawResult;
        const players = await this.assertDrawable(
          tx,
          category,
          pairs.flatMap((pair) => pair.players.map((player) => player.id))
        );
        await this.assertNobodyLeft(tx, categoryId, draw.createdAt, players);
        const nameOf = new Map(players.map((p) => [p.id, p.name]));

        const appliedAt = new Date();
        for (const [index, pair] of pairs.entries()) {
          const ids = pair.players.map((player) => player.id);
          await tx.tournamentPair.create({
            data: {
              tournamentId: category.tournamentId,
              name: ids.map((id) => nameOf.get(id)).join(' / '),
              type: category.type,
              members: {
                create: ids.map((playerId, i) => ({
                  playerId,
                  position: i + 1,
                })),
              },
              registrations: {
                // Explicit and increasing: registrations are read by createdAt,
                // and now() is constant inside a transaction.
                create: {
                  categoryId,
                  createdAt: new Date(appliedAt.getTime() + index),
                },
              },
            },
          });
        }

        const applied = await tx.tournamentDraw.update({
          where: { id: drawId },
          data: { status: 'APPLIED', appliedAt },
          include: PAIR_DRAW_INCLUDE,
        });
        return toPairDrawResponse(applied);
      },
      { timeout: 60000, maxWait: 10000 }
    );
  }

  /**
   * Shared by draw and apply, since anything may change in between: the
   * category takes teams of two, has no matches yet, and every player is on
   * the roster without a team here. Returns the players.
   */
  private async assertDrawable(
    db: Prisma.TransactionClient,
    category: Pick<
      Category,
      'id' | 'tournamentId' | 'registrationMode' | 'teamSize'
    >,
    playerIds: string[]
  ): Promise<PlayerSnapshot[]> {
    if (category.registrationMode !== 'TEAM' || category.teamSize !== 2) {
      throw new BadRequestException({
        code: 'PAIR_DRAW_NOT_DOUBLES',
        message: 'Pairs can only be drawn in a category with teams of two',
      });
    }
    // New teams would be missing from groups and brackets that already exist.
    const matches = await db.categoryMatch.count({
      where: { categoryId: category.id },
    });
    if (matches > 0) {
      throw new BadRequestException({
        code: 'PAIR_DRAW_HAS_MATCHES',
        message: 'Matches have already been generated for this category',
      });
    }

    const players = await db.tournamentPlayer.findMany({
      where: { id: { in: playerIds }, tournamentId: category.tournamentId },
      select: PLAYER_SELECT,
    });
    const taken = await db.categoryRegistration.count({
      where: {
        categoryId: category.id,
        OR: [
          { tournamentPlayerId: { in: playerIds } },
          { pair: { members: { some: { playerId: { in: playerIds } } } } },
        ],
      },
    });
    if (players.length !== playerIds.length || taken > 0) {
      throw playersChanged();
    }
    return players;
  }

  /**
   * A solo player who withdrew can still be on the roster when the organizer
   * added them, so the roster check alone would pair them.
   */
  private async assertNobodyLeft(
    tx: Prisma.TransactionClient,
    categoryId: string,
    since: Date,
    players: PlayerSnapshot[]
  ) {
    const left = await tx.tournamentRegistrationRequest.count({
      where: {
        categoryId,
        isSolo: true,
        status: 'CANCELLED',
        updatedAt: { gte: since },
        user: {
          tournamentPlayers: { some: { id: { in: players.map((p) => p.id) } } },
        },
      },
    });
    if (left > 0) throw playersChanged();
  }

  private assertGenders(players: PlayerSnapshot[]) {
    const missing = players.filter((player) => !canPlayMixed(player));
    if (missing.length === 0) return;
    throw new BadRequestException({
      code: 'PAIR_DRAW_GENDER_REQUIRED',
      message: 'Set the gender of every player before a mixed draw',
      playerIds: missing.map((player) => player.id),
    });
  }
}
