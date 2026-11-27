import { Injectable } from '@nestjs/common';
import { CategoryFormat, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { getRoundOrder } from './bracket-layout';

type Db = Prisma.TransactionClient;

type ParticipantSlot = { categoryRegistrationId: string; position: number };

/** An elimination match as endMatch / resetMatchResult hold it. */
export interface ProgressedMatch {
  id: string;
  categoryId: string;
  round: string;
  matchNumber: number;
  winnerId: string | null;
  winnerNextMatchId: string | null;
  winnerNextSlot: number | null;
  loserNextMatchId: string | null;
  loserNextSlot: number | null;
  participants: ParticipantSlot[];
}

const slotsOf = (match: ProgressedMatch): ParticipantSlot[] =>
  match.participants.map((participant) => ({
    categoryRegistrationId: participant.categoryRegistrationId,
    position: participant.position,
  }));

/**
 * Moves elimination results through the bracket and back: single elimination
 * by round position (advanceWinner), double elimination by its stored routing.
 */
@Injectable()
export class CategoryBracketProgressionService {
  constructor(private prisma: PrismaService) {}

  /** Push a finished elimination match's winner (and loser) downstream. */
  async advanceFromResult(match: ProgressedMatch): Promise<void> {
    if (await this.isDoubleElimination(match.categoryId)) {
      await this.advanceDoubleElimination({
        id: match.id,
        categoryId: match.categoryId,
        round: match.round,
        winnerId: match.winnerId,
        winnerNextMatchId: match.winnerNextMatchId,
        winnerNextSlot: match.winnerNextSlot,
        loserNextMatchId: match.loserNextMatchId,
        loserNextSlot: match.loserNextSlot,
        participants: slotsOf(match),
      });
    } else {
      await this.advanceWinner({
        id: match.id,
        categoryId: match.categoryId,
        round: match.round,
        matchNumber: match.matchNumber,
        winnerId: match.winnerId,
        participants: slotsOf(match),
      });
    }
  }

  /** Undo {@link advanceFromResult} before a finished match is reset. */
  async revertResult(match: ProgressedMatch): Promise<void> {
    if (await this.isDoubleElimination(match.categoryId)) {
      await this.removeAdvancedDoubleElimination({
        id: match.id,
        categoryId: match.categoryId,
        round: match.round,
        winnerId: match.winnerId,
        winnerNextMatchId: match.winnerNextMatchId,
        winnerNextSlot: match.winnerNextSlot,
        loserNextMatchId: match.loserNextMatchId,
        loserNextSlot: match.loserNextSlot,
        participants: slotsOf(match),
      });
    } else {
      await this.removeAdvancedWinner({
        id: match.id,
        categoryId: match.categoryId,
        round: match.round,
        winnerId: match.winnerId,
        participants: slotsOf(match),
      });
    }
  }

  private async isDoubleElimination(categoryId: string): Promise<boolean> {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
      select: { format: true },
    });
    return category?.format === CategoryFormat.DOUBLE_ELIMINATION;
  }

  /**
   * Reverse {@link advanceWinner}: remove the participant this match's winner
   * (and, for SF, its loser) placed into the next round / 3RD-place match.
   * Only removes from downstream matches that have not themselves started, so
   * an in-progress or finished later round is never corrupted.
   */
  private async removeAdvancedWinner(match: {
    id: string;
    categoryId: string;
    round: string;
    winnerId: string | null;
    participants: Array<{ categoryRegistrationId: string; position: number }>;
  }) {
    if (!match.winnerId) return;

    const roundMatches = await this.prisma.categoryMatch.findMany({
      where: {
        categoryId: match.categoryId,
        round: match.round,
        groupId: null,
      },
      orderBy: { matchNumber: 'asc' },
    });

    const matchIndex = roundMatches.findIndex((m) => m.id === match.id);
    if (matchIndex === -1) return;

    const roundOrder = getRoundOrder();
    const currentRoundIdx = roundOrder.indexOf(match.round);
    if (currentRoundIdx === -1 || currentRoundIdx >= roundOrder.length - 1) {
      return;
    }

    const nextRound = roundOrder[currentRoundIdx + 1];
    const nextRoundMatches = await this.prisma.categoryMatch.findMany({
      where: {
        categoryId: match.categoryId,
        round: nextRound,
        groupId: null,
      },
      orderBy: { matchNumber: 'asc' },
    });

    const nextMatchIndex = Math.floor(matchIndex / 2);
    const nextMatch = nextRoundMatches[nextMatchIndex];
    if (nextMatch && nextMatch.status === 'SCHEDULED') {
      const position = (matchIndex % 2) + 1;
      await this.prisma.categoryMatchParticipant.deleteMany({
        where: {
          matchId: nextMatch.id,
          position,
          categoryRegistrationId: match.winnerId,
        },
      });
    }

    // SF loser was placed into the 3RD-place match — undo that too.
    if (match.round === 'SF') {
      const thirdPlaceMatches = await this.prisma.categoryMatch.findMany({
        where: { categoryId: match.categoryId, round: '3RD', groupId: null },
        orderBy: { matchNumber: 'asc' },
      });
      const thirdPlaceMatch = thirdPlaceMatches[0];
      if (thirdPlaceMatch && thirdPlaceMatch.status === 'SCHEDULED') {
        const loser = match.participants.find(
          (p) => p.categoryRegistrationId !== match.winnerId
        );
        if (loser) {
          const loserPosition = (matchIndex % 2) + 1;
          await this.prisma.categoryMatchParticipant.deleteMany({
            where: {
              matchId: thirdPlaceMatch.id,
              position: loserPosition,
              categoryRegistrationId: loser.categoryRegistrationId,
            },
          });
        }
      }
    }
  }

  private async advanceWinner(match: {
    id: string;
    categoryId: string;
    round: string;
    matchNumber: number;
    winnerId: string | null;
    participants: Array<{ categoryRegistrationId: string; position: number }>;
  }) {
    if (!match.winnerId) return;

    // Get all matches in the same round to determine match index
    const roundMatches = await this.prisma.categoryMatch.findMany({
      where: {
        categoryId: match.categoryId,
        round: match.round,
        groupId: null, // elimination matches have no group
      },
      orderBy: { matchNumber: 'asc' },
    });

    const matchIndex = roundMatches.findIndex((m) => m.id === match.id);
    if (matchIndex === -1) return;

    // Determine next round
    const roundOrder = getRoundOrder();
    const currentRoundIdx = roundOrder.indexOf(match.round);
    if (currentRoundIdx === -1 || currentRoundIdx >= roundOrder.length - 1)
      return;

    const nextRound = roundOrder[currentRoundIdx + 1];

    // Find the next round match
    const nextRoundMatches = await this.prisma.categoryMatch.findMany({
      where: {
        categoryId: match.categoryId,
        round: nextRound,
        groupId: null,
      },
      orderBy: { matchNumber: 'asc' },
    });

    const nextMatchIndex = Math.floor(matchIndex / 2);
    if (nextMatchIndex >= nextRoundMatches.length) return;

    const nextMatch = nextRoundMatches[nextMatchIndex];
    const position = (matchIndex % 2) + 1; // 1 or 2

    // Check if participant already exists
    const existingParticipant =
      await this.prisma.categoryMatchParticipant.findFirst({
        where: { matchId: nextMatch.id, position },
      });

    if (!existingParticipant) {
      await this.prisma.categoryMatchParticipant.create({
        data: {
          matchId: nextMatch.id,
          categoryRegistrationId: match.winnerId,
          position,
        },
      });
    }

    // SF loser → 3RD place match
    if (match.round === 'SF') {
      const category = await this.prisma.category.findUnique({
        where: { id: match.categoryId },
      });
      if (category?.thirdPlaceMatch) {
        const thirdPlaceMatches = await this.prisma.categoryMatch.findMany({
          where: { categoryId: match.categoryId, round: '3RD', groupId: null },
          orderBy: { matchNumber: 'asc' },
        });
        if (thirdPlaceMatches.length > 0) {
          const loser = match.participants.find(
            (p) => p.categoryRegistrationId !== match.winnerId
          );
          if (loser) {
            const loserPosition = (matchIndex % 2) + 1;
            const existing =
              await this.prisma.categoryMatchParticipant.findFirst({
                where: {
                  matchId: thirdPlaceMatches[0].id,
                  position: loserPosition,
                },
              });
            if (!existing) {
              await this.prisma.categoryMatchParticipant.create({
                data: {
                  matchId: thirdPlaceMatches[0].id,
                  categoryRegistrationId: loser.categoryRegistrationId,
                  position: loserPosition,
                },
              });
            }
          }
        }
      }
    }
  }

  /**
   * Advance a finished double-elimination match using its stored routing.
   * Sends the winner to winnerNext and the loser to loserNext, then resolves
   * the grand-final / bracket-reset specifics.
   */
  private async advanceDoubleElimination(match: {
    id: string;
    categoryId: string;
    round: string;
    winnerId: string | null;
    winnerNextMatchId: string | null;
    winnerNextSlot: number | null;
    loserNextMatchId: string | null;
    loserNextSlot: number | null;
    participants: Array<{ categoryRegistrationId: string; position: number }>;
  }): Promise<void> {
    if (!match.winnerId) return;
    const loser = match.participants.find(
      (p) => p.categoryRegistrationId !== match.winnerId
    );

    // Grand final: decide champion or trigger the reset match.
    if (match.round === 'GF') {
      const upperRep = match.participants.find((p) => p.position === 1);
      const resetMatch = await this.prisma.categoryMatch.findFirst({
        where: { categoryId: match.categoryId, round: 'GF2', groupId: null },
      });
      const lowerRepWon =
        !upperRep || upperRep.categoryRegistrationId !== match.winnerId;
      if (resetMatch && lowerRepWon) {
        // Lower-bracket champion forced a reset → replay with both finalists.
        for (const p of match.participants) {
          await this.placeParticipant(
            resetMatch.id,
            p.categoryRegistrationId,
            p.position
          );
        }
      } else if (resetMatch && !lowerRepWon) {
        // Upper-bracket champion won outright → the reset match is not played.
        await this.prisma.categoryMatch.update({
          where: { id: resetMatch.id },
          data: { status: 'CANCELLED' },
        });
      }
      return;
    }
    if (match.round === 'GF2') return; // reset winner is the champion

    // Normal upper/lower routing.
    if (match.winnerNextMatchId && match.winnerNextSlot) {
      await this.placeParticipant(
        match.winnerNextMatchId,
        match.winnerId,
        match.winnerNextSlot
      );
    }
    if (loser && match.loserNextMatchId && match.loserNextSlot) {
      await this.placeParticipant(
        match.loserNextMatchId,
        loser.categoryRegistrationId,
        match.loserNextSlot
      );
    }
  }

  /**
   * Reverse {@link advanceDoubleElimination}: pull the winner / loser this match
   * pushed into downstream matches, but only when those matches have not yet
   * started, so an in-progress or finished later match is never corrupted.
   */
  private async removeAdvancedDoubleElimination(match: {
    id: string;
    categoryId: string;
    round: string;
    winnerId: string | null;
    winnerNextMatchId: string | null;
    winnerNextSlot: number | null;
    loserNextMatchId: string | null;
    loserNextSlot: number | null;
    participants: Array<{ categoryRegistrationId: string; position: number }>;
  }): Promise<void> {
    if (!match.winnerId) return;
    const loser = match.participants.find(
      (p) => p.categoryRegistrationId !== match.winnerId
    );

    if (match.round === 'GF') {
      const resetMatch = await this.prisma.categoryMatch.findFirst({
        where: { categoryId: match.categoryId, round: 'GF2', groupId: null },
      });
      if (resetMatch && resetMatch.status !== 'FINISHED') {
        await this.prisma.categoryMatchParticipant.deleteMany({
          where: { matchId: resetMatch.id },
        });
        if (resetMatch.status === 'CANCELLED') {
          await this.prisma.categoryMatch.update({
            where: { id: resetMatch.id },
            data: { status: 'SCHEDULED' },
          });
        }
      }
      return;
    }
    if (match.round === 'GF2') return;

    if (match.winnerNextMatchId && match.winnerNextSlot) {
      const next = await this.prisma.categoryMatch.findUnique({
        where: { id: match.winnerNextMatchId },
      });
      if (next && next.status === 'SCHEDULED') {
        await this.prisma.categoryMatchParticipant.deleteMany({
          where: {
            matchId: match.winnerNextMatchId,
            position: match.winnerNextSlot,
            categoryRegistrationId: match.winnerId,
          },
        });
      }
    }
    if (loser && match.loserNextMatchId && match.loserNextSlot) {
      const next = await this.prisma.categoryMatch.findUnique({
        where: { id: match.loserNextMatchId },
      });
      if (next && next.status === 'SCHEDULED') {
        await this.prisma.categoryMatchParticipant.deleteMany({
          where: {
            matchId: match.loserNextMatchId,
            position: match.loserNextSlot,
            categoryRegistrationId: loser.categoryRegistrationId,
          },
        });
      }
    }
  }

  /** Create a match participant at the given slot if it isn't taken yet. */
  async placeParticipant(
    matchId: string,
    categoryRegistrationId: string,
    position: number,
    db: Db = this.prisma
  ): Promise<void> {
    const existing = await db.categoryMatchParticipant.findFirst({
      where: { matchId, position },
    });
    if (existing) return;
    await db.categoryMatchParticipant.create({
      data: { matchId, categoryRegistrationId, position },
    });
  }
}
