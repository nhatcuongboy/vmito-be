import { Injectable } from '@nestjs/common';
import { MatchFormat, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  BRACKET_TRANSACTION_OPTIONS,
  buildBracketSlots,
  buildFormatForRound,
} from './bracket-layout';
import {
  assertBracketNotPlayed,
  eliminationMatchesWhere,
} from './bracket-played.guard';
import { CategoryAccessService } from './category-access.service';
import { CategoryBracketProgressionService } from './category-bracket-progression.service';

type Db = Prisma.TransactionClient;

/**
 * Double-elimination bracket generation: upper and lower brackets, grand
 * final and optional reset, written in one transaction, then BYE settlement.
 * Advancement after results lives in CategoryBracketProgressionService.
 */
@Injectable()
export class CategoryDoubleEliminationService {
  constructor(
    private prisma: PrismaService,
    private categoryAccess: CategoryAccessService,
    private progression: CategoryBracketProgressionService
  ) {}

  /**
   * Generate a full double-elimination bracket: an upper (winners) bracket
   * identical to single-elim, a lower (losers) bracket that catches every
   * upper-bracket loser, and a grand final. When the category is configured as
   * a "true" double elimination, a bracket-reset match (GF2) is also created so
   * the lower-bracket champion must beat the upper-bracket champion twice.
   *
   * Routing is stored explicitly on every match via winnerNextMatchId/Slot and
   * loserNextMatchId/Slot so advancement never relies on positional index math
   * (which only works for a single bracket). The grand-final reset is resolved
   * dynamically when the GF is played (CategoryBracketProgressionService).
   */
  async generateDoubleEliminationBracket(
    categoryId: string,
    registrationIds: string[]
  ): Promise<void> {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });

    // Seed registrations into the upper-bracket first-round slots (null = BYE).
    const {
      bracketSize,
      totalRounds: upperRounds,
      roundNames,
      slots,
    } = buildBracketSlots(registrationIds);
    const formatForRound = buildFormatForRound(category);

    const fc = category?.formatConfig as {
      doubleElimination?: { isTrueDoubleElimination?: boolean };
    } | null;
    const isReset = fc?.doubleElimination?.isTrueDoubleElimination === true;

    // One transaction: a failure part-way never leaves a half-built bracket.
    await this.prisma.$transaction(
      (tx) =>
        this.persistDoubleEliminationBracket(tx, {
          categoryId,
          tournamentId: category!.tournamentId,
          bracketSize,
          upperRounds,
          roundNames,
          slots,
          formatForRound,
          isReset,
        }),
      BRACKET_TRANSACTION_OPTIONS
    );
  }

  private async persistDoubleEliminationBracket(
    tx: Db,
    plan: {
      categoryId: string;
      tournamentId: string;
      bracketSize: number;
      upperRounds: number;
      roundNames: string[];
      slots: (string | null)[];
      formatForRound: (round: string) => MatchFormat;
      isReset: boolean;
    }
  ): Promise<void> {
    const { categoryId, bracketSize, upperRounds, slots, formatForRound } =
      plan;
    // Wipe any previously generated elimination matches for this category,
    // unless they were played.
    await assertBracketNotPlayed(tx, categoryId);
    await tx.categoryMatch.deleteMany({
      where: eliminationMatchesWhere(categoryId),
    });

    let globalMatchNumber =
      await this.categoryAccess.getNextTournamentMatchNumber(
        plan.tournamentId,
        tx
      );

    type BracketMatch = Awaited<ReturnType<typeof tx.categoryMatch.create>>;

    // Upper-bracket round labels (UB-QF / UB-SF / UB-F, etc).
    const ubNames = plan.roundNames.map((s) => `UB-${s}`);

    // Create the upper bracket: round 0 carries the seeded participants /
    // BYEs, later rounds are empty shells.
    const ub: BracketMatch[][] = [];
    for (let r = 0; r < upperRounds; r++) {
      const matchesInRound = bracketSize / Math.pow(2, r + 1);
      const roundMatches: BracketMatch[] = [];
      for (let i = 0; i < matchesInRound; i++) {
        let data: Prisma.CategoryMatchCreateInput = {
          category: { connect: { id: categoryId } },
          round: ubNames[r],
          matchNumber: globalMatchNumber++,
          status: 'SCHEDULED',
          bracketType: 'UPPER',
          matchFormat: formatForRound(ubNames[r]),
        };
        if (r === 0) {
          const slot1 = slots[i * 2];
          const slot2 = slots[i * 2 + 1];
          if (slot1 && slot2) {
            data = {
              ...data,
              participants: {
                create: [
                  { categoryRegistrationId: slot1, position: 1 },
                  { categoryRegistrationId: slot2, position: 2 },
                ],
              },
            };
          } else if (slot1 || slot2) {
            const realPlayer = (slot1 || slot2)!;
            data = {
              ...data,
              status: 'FINISHED',
              winnerId: realPlayer,
              score: 'BYE',
              participants: {
                create: [{ categoryRegistrationId: realPlayer, position: 1 }],
              },
            };
          }
        }
        const match = await tx.categoryMatch.create({
          data,
          include: { participants: true, court: true },
        });
        roundMatches.push(match);
      }
      ub.push(roundMatches);
    }

    // Lower bracket: 2R-2 rounds. Match counts follow the canonical pattern —
    // round 0 pairs the first-round upper losers, "drop" (odd) rounds mix the
    // previous lower winners with the next batch of upper losers, and "minor"
    // (even) rounds halve via internal pairing.
    const lbRoundCount = Math.max(0, 2 * upperRounds - 2);
    const lbCounts: number[] = [];
    for (let k = 0; k < lbRoundCount; k++) {
      if (k === 0) lbCounts.push(bracketSize / 4);
      else if (k % 2 === 1) lbCounts.push(lbCounts[k - 1]);
      else lbCounts.push(lbCounts[k - 1] / 2);
    }
    const lb: BracketMatch[][] = [];
    for (let k = 0; k < lbRoundCount; k++) {
      const roundMatches: BracketMatch[] = [];
      const label = k === lbRoundCount - 1 ? 'LB-F' : `LB-${k + 1}`;
      for (let i = 0; i < lbCounts[k]; i++) {
        const match = await tx.categoryMatch.create({
          data: {
            category: { connect: { id: categoryId } },
            round: label,
            matchNumber: globalMatchNumber++,
            status: 'SCHEDULED',
            bracketType: 'LOWER',
            matchFormat: formatForRound(label),
          },
          include: { participants: true, court: true },
        });
        roundMatches.push(match);
      }
      lb.push(roundMatches);
    }

    // Grand final (+ optional reset shell).
    const grandFinal = await tx.categoryMatch.create({
      data: {
        category: { connect: { id: categoryId } },
        round: 'GF',
        matchNumber: globalMatchNumber++,
        status: 'SCHEDULED',
        bracketType: 'GF',
        matchFormat: formatForRound('GF'),
      },
      include: { participants: true, court: true },
    });
    let grandFinalReset: BracketMatch | null = null;
    if (plan.isReset) {
      grandFinalReset = await tx.categoryMatch.create({
        data: {
          category: { connect: { id: categoryId } },
          round: 'GF2',
          matchNumber: globalMatchNumber++,
          status: 'SCHEDULED',
          bracketType: 'GF',
          matchFormat: formatForRound('GF2'),
        },
        include: { participants: true, court: true },
      });
    }

    // ─── Wire up routing (winner/loser → next match + slot) ───
    const link = (
      matchId: string,
      data: {
        winnerNextMatchId?: string;
        winnerNextSlot?: number;
        loserNextMatchId?: string;
        loserNextSlot?: number;
      }
    ) => tx.categoryMatch.update({ where: { id: matchId }, data });

    // Upper bracket winner/loser routing.
    for (let r = 0; r < upperRounds; r++) {
      for (let i = 0; i < ub[r].length; i++) {
        const isUpperFinal = r === upperRounds - 1;
        // Winner destination.
        const winnerNextMatchId = isUpperFinal
          ? grandFinal.id
          : ub[r + 1][Math.floor(i / 2)].id;
        const winnerNextSlot = isUpperFinal ? 1 : (i % 2) + 1;
        // Loser destination in the lower bracket.
        let loserNextMatchId: string | undefined;
        let loserNextSlot: number | undefined;
        if (lbRoundCount > 0) {
          if (r === 0) {
            // First-round losers pair up into LB round 0.
            loserNextMatchId = lb[0][Math.floor(i / 2)].id;
            loserNextSlot = (i % 2) + 1;
          } else {
            // Round m losers drop into LB drop-round (2m-1), slot 2.
            const lbRound = 2 * r - 1;
            loserNextMatchId = lb[lbRound][i].id;
            loserNextSlot = 2;
          }
        }
        await link(ub[r][i].id, {
          winnerNextMatchId,
          winnerNextSlot,
          loserNextMatchId,
          loserNextSlot,
        });
      }
    }

    // Lower bracket winner routing (losers are eliminated → no loserNext).
    for (let k = 0; k < lbRoundCount; k++) {
      const isLast = k === lbRoundCount - 1;
      for (let j = 0; j < lb[k].length; j++) {
        let winnerNextMatchId: string;
        let winnerNextSlot: number;
        if (isLast) {
          winnerNextMatchId = grandFinal.id;
          winnerNextSlot = 2;
        } else if (k % 2 === 0) {
          // Even (minor / first) round → next drop round, slot 1.
          winnerNextMatchId = lb[k + 1][j].id;
          winnerNextSlot = 1;
        } else {
          // Odd (drop) round → internal pairing in the next minor round.
          winnerNextMatchId = lb[k + 1][Math.floor(j / 2)].id;
          winnerNextSlot = (j % 2) + 1;
        }
        await link(lb[k][j].id, { winnerNextMatchId, winnerNextSlot });
      }
    }

    // Settle every BYE so single-fed downstream matches auto-advance and dead
    // (double-BYE) matches resolve before any real match is played.
    await this.settleByes(categoryId, tx);

    void grandFinalReset; // reset shell is populated dynamically at the GF
  }

  /**
   * Resolve BYE cascades across an explicitly-linked bracket. Repeatedly looks
   * for matches whose every feeder (matches pointing at it via winnerNext /
   * loserNext) is FINISHED: such a match auto-finishes when it holds a single
   * participant (BYE) or carries none (dead slot), pushing the result onward.
   */
  private async settleByes(
    categoryId: string,
    db: Db = this.prisma
  ): Promise<void> {
    // A bounded number of passes (one per round depth is plenty); guard against
    // any accidental cycle with a hard cap.
    for (let pass = 0; pass < 64; pass++) {
      const matches = await db.categoryMatch.findMany({
        where: { categoryId, groupId: null, round: { not: 'GROUP' } },
        include: { participants: true },
      });
      const byId = new Map(matches.map((m) => [m.id, m]));

      // Feeder count per match (how many upstream matches route into it).
      const feederTotal = new Map<string, number>();
      const feederDone = new Map<string, number>();
      for (const m of matches) {
        for (const target of [m.winnerNextMatchId, m.loserNextMatchId]) {
          if (!target || !byId.has(target)) continue;
          feederTotal.set(target, (feederTotal.get(target) ?? 0) + 1);
          if (m.status === 'FINISHED') {
            feederDone.set(target, (feederDone.get(target) ?? 0) + 1);
          }
        }
      }

      let changed = false;
      for (const m of matches) {
        if (m.status === 'FINISHED') continue;
        if (m.round === 'GF' || m.round === 'GF2') continue; // resolved at play
        const total = feederTotal.get(m.id) ?? 0;
        if (total === 0) continue; // first round; real matches handled at gen
        const done = feederDone.get(m.id) ?? 0;
        if (done < total) continue; // still waiting on a feeder

        if (m.participants.length === 1) {
          // BYE: the lone participant advances.
          const winnerId = m.participants[0].categoryRegistrationId;
          await db.categoryMatch.update({
            where: { id: m.id },
            data: { status: 'FINISHED', winnerId, score: 'BYE' },
          });
          if (m.winnerNextMatchId && m.winnerNextSlot) {
            await this.progression.placeParticipant(
              m.winnerNextMatchId,
              winnerId,
              m.winnerNextSlot,
              db
            );
          }
          changed = true;
        } else if (m.participants.length === 0) {
          // Dead slot (both feeders were BYEs): finish with no winner so the
          // downstream "all feeders done" check can proceed.
          await db.categoryMatch.update({
            where: { id: m.id },
            data: { status: 'FINISHED', score: 'BYE' },
          });
          changed = true;
        }
      }
      if (!changed) break;
    }
  }
}
