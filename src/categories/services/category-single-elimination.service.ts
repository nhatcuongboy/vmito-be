import { BadRequestException, Injectable } from '@nestjs/common';
import { MatchStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  BRACKET_TRANSACTION_OPTIONS,
  buildBracketSlots,
  buildFormatForRound,
} from './bracket-layout';
import { CategoryAccessService } from './category-access.service';

const BRACKET_MATCH_INCLUDE = {
  participants: true,
  court: true,
} satisfies Prisma.CategoryMatchInclude;
/**
 * Deliberately the generic `create` payload, as before the split: the Swagger
 * plugin infers the complete-group-stage response from this type, and a
 * narrower one would add a response schema to the exported OpenAPI contract.
 */
type BracketMatch = Awaited<
  ReturnType<PrismaService['categoryMatch']['create']>
>;

/**
 * Single-elimination brackets: full (re)generation from seeded entrants, and
 * filling pre-created shells in place. Both write in one transaction.
 */
@Injectable()
export class CategorySingleEliminationService {
  constructor(
    private prisma: PrismaService,
    private categoryAccess: CategoryAccessService
  ) {}

  /**
   * Replace the category's elimination matches with a fresh single-elimination
   * bracket seeded from `registrationIds` (null = BYE). BYE matches finish at
   * once and their winner is placed in round two.
   *
   * Returns the matches as created, in match-number order: round-two matches
   * are created before BYE winners are placed, so their `participants` are
   * empty in this response even though the stored rows hold the BYE winners.
   */
  async generateEliminationBracket(
    categoryId: string,
    registrationIds: (string | null)[]
  ): Promise<BracketMatch[]> {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    const { bracketSize, totalRounds, roundNames, slots } =
      buildBracketSlots(registrationIds);
    // Elimination format (or the category default), with per-round overrides
    // from formatConfig.roundFormats.
    const formatForRound = buildFormatForRound(category);

    return this.prisma.$transaction(async (tx) => {
      // Delete any existing elimination matches
      await tx.categoryMatch.deleteMany({
        where: { categoryId, groupId: null, round: { not: 'GROUP' } },
      });

      let globalMatchNumber =
        await this.categoryAccess.getNextTournamentMatchNumber(
          category!.tournamentId,
          tx
        );
      const shell = (round: string) => ({
        categoryId,
        round,
        matchNumber: globalMatchNumber++,
        status: MatchStatus.SCHEDULED,
        matchFormat: formatForRound(round),
      });

      // First round: real matches, and BYEs that finish immediately.
      const firstRound: BracketMatch[] = [];
      const byeAdvances: { registrationId: string; matchIndex: number }[] = [];
      for (let i = 0; i < bracketSize / 2; i++) {
        const slot1 = slots[i * 2];
        const slot2 = slots[i * 2 + 1];

        if (slot1 && slot2) {
          firstRound.push(
            await tx.categoryMatch.create({
              data: {
                ...shell(roundNames[0]),
                participants: {
                  create: [
                    { categoryRegistrationId: slot1, position: 1 },
                    { categoryRegistrationId: slot2, position: 2 },
                  ],
                },
              },
              include: BRACKET_MATCH_INCLUDE,
            })
          );
        } else if (slot1 || slot2) {
          const realPlayer = (slot1 || slot2)!;
          firstRound.push(
            await tx.categoryMatch.create({
              data: {
                ...shell(roundNames[0]),
                status: MatchStatus.FINISHED,
                winnerId: realPlayer,
                score: 'BYE',
                participants: {
                  create: [{ categoryRegistrationId: realPlayer, position: 1 }],
                },
              },
              include: BRACKET_MATCH_INCLUDE,
            })
          );
          byeAdvances.push({ registrationId: realPlayer, matchIndex: i });
        }
        // If both null (shouldn't happen with proper seeding), skip
      }

      // Round two, one row at a time: BYE winners are placed by these ids.
      const secondRound: BracketMatch[] = [];
      for (let i = 0; totalRounds > 1 && i < bracketSize / 4; i++) {
        secondRound.push(
          await tx.categoryMatch.create({
            data: shell(roundNames[1]),
            include: BRACKET_MATCH_INCLUDE,
          })
        );
      }

      // Later rounds and the 3rd-place match: nothing needs their ids.
      const laterShells: Prisma.CategoryMatchCreateManyInput[] = [];
      for (let round = 2; round < totalRounds; round++) {
        const matchesInRound = bracketSize / Math.pow(2, round + 1);
        for (let i = 0; i < matchesInRound; i++) {
          laterShells.push(shell(roundNames[round]));
        }
      }
      // 3rd place match if configured and the bracket has at least an SF
      if (category?.thirdPlaceMatch && totalRounds >= 2) {
        laterShells.push(shell('3RD'));
      }
      let laterRounds: BracketMatch[] = [];
      if (laterShells.length > 0) {
        await tx.categoryMatch.createMany({ data: laterShells });
        laterRounds = await tx.categoryMatch.findMany({
          where: {
            categoryId,
            groupId: null,
            matchNumber: { in: laterShells.map((m) => m.matchNumber) },
          },
          include: BRACKET_MATCH_INCLUDE,
          orderBy: { matchNumber: 'asc' },
        });
      }

      // Advance BYE winners to their round-two matches
      const byeParticipants = byeAdvances
        .filter((bye) => Math.floor(bye.matchIndex / 2) < secondRound.length)
        .map((bye) => ({
          matchId: secondRound[Math.floor(bye.matchIndex / 2)].id,
          categoryRegistrationId: bye.registrationId,
          position: (bye.matchIndex % 2) + 1,
        }));
      if (byeParticipants.length > 0) {
        await tx.categoryMatchParticipant.createMany({ data: byeParticipants });
      }

      return [...firstRound, ...secondRound, ...laterRounds];
    }, BRACKET_TRANSACTION_OPTIONS);
  }

  /**
   * Fill the existing first-round shell matches with the seeded advancing teams
   * WITHOUT deleting/recreating, so any court/time already assigned is kept.
   * Returns false when shells are absent or their count no longer matches the
   * bracket (e.g. config changed), so the caller can fall back to a full regen.
   *
   * Matches that already have teams are left alone, unless `replace` is set:
   * then the bracket is emptied first, which is refused once it has been played.
   */
  async fillEliminationBracket(
    categoryId: string,
    registrationIds: (string | null)[],
    options: { replace?: boolean } = {}
  ): Promise<boolean> {
    const { bracketSize, totalRounds, roundNames, slots } =
      buildBracketSlots(registrationIds);

    return this.prisma.$transaction(async (tx) => {
      if (options.replace) await this.emptyBracket(tx, categoryId);

      const firstRoundMatches = await tx.categoryMatch.findMany({
        where: { categoryId, groupId: null, round: roundNames[0] },
        orderBy: { matchNumber: 'asc' },
        include: { participants: true },
      });

      // No shells, or structure no longer matches → let caller regenerate.
      if (firstRoundMatches.length !== bracketSize / 2) return false;

      const byeAdvances: { registrationId: string; matchIndex: number }[] = [];

      for (let i = 0; i < firstRoundMatches.length; i++) {
        const match = firstRoundMatches[i];
        if (match.participants.length > 0) continue; // already filled
        const slot1 = slots[i * 2];
        const slot2 = slots[i * 2 + 1];

        if (slot1 && slot2) {
          await tx.categoryMatchParticipant.createMany({
            data: [
              { matchId: match.id, categoryRegistrationId: slot1, position: 1 },
              { matchId: match.id, categoryRegistrationId: slot2, position: 2 },
            ],
          });
        } else if (slot1 || slot2) {
          const realPlayer = (slot1 || slot2)!;
          await tx.categoryMatchParticipant.create({
            data: {
              matchId: match.id,
              categoryRegistrationId: realPlayer,
              position: 1,
            },
          });
          await tx.categoryMatch.update({
            where: { id: match.id },
            data: { status: 'FINISHED', winnerId: realPlayer, score: 'BYE' },
          });
          byeAdvances.push({ registrationId: realPlayer, matchIndex: i });
        }
      }

      // Advance BYE winners into the next round's existing shells.
      if (byeAdvances.length > 0 && totalRounds > 1) {
        const secondRoundMatches = await tx.categoryMatch.findMany({
          where: { categoryId, groupId: null, round: roundNames[1] },
          orderBy: { matchNumber: 'asc' },
        });
        for (const bye of byeAdvances) {
          const nextMatchIndex = Math.floor(bye.matchIndex / 2);
          if (nextMatchIndex >= secondRoundMatches.length) continue;
          const position = (bye.matchIndex % 2) + 1;
          const existing = await tx.categoryMatchParticipant.findFirst({
            where: { matchId: secondRoundMatches[nextMatchIndex].id, position },
          });
          if (!existing) {
            await tx.categoryMatchParticipant.create({
              data: {
                matchId: secondRoundMatches[nextMatchIndex].id,
                categoryRegistrationId: bye.registrationId,
                position,
              },
            });
          }
        }
      }

      return true;
    }, BRACKET_TRANSACTION_OPTIONS);
  }
  /** Take every team out of the bracket, keeping the matches' court and time. */
  private async emptyBracket(tx: Prisma.TransactionClient, categoryId: string) {
    const bracket = {
      categoryId,
      groupId: null,
      round: { not: 'GROUP' },
    } satisfies Prisma.CategoryMatchWhereInput;
    const played = await tx.categoryMatch.count({
      where: {
        ...bracket,
        OR: [
          { status: MatchStatus.IN_PROGRESS },
          { AND: [{ score: { not: null } }, { score: { not: 'BYE' } }] },
        ],
      },
    });
    if (played > 0) {
      throw new BadRequestException({
        code: 'HAS_SCORED_ELIMINATION',
        message:
          'Cannot redraw the playoff bracket after a playoff match has been started or scored',
      });
    }
    await tx.categoryMatchParticipant.deleteMany({ where: { match: bracket } });
    await tx.categoryMatch.updateMany({
      where: { ...bracket, score: 'BYE' },
      data: { status: MatchStatus.SCHEDULED, winnerId: null, score: null },
    });
  }
}
