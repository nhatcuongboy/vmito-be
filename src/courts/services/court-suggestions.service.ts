import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { Player, MatchType } from '@prisma/client';
import { GeminiService } from '../../ai/gemini.service';
import {
  Language,
  DEFAULT_LANGUAGE,
} from '../../common/constants/language.enum';
import {
  LEVEL_SHORT_LABELS,
  getLevelRank,
} from '../../common/constants/level.constants';
import { findPlayersBookedElsewhere } from '../court-pre-selection.helper';

/** Suggesting the next players for a court (level-balanced, optionally via AI). */
@Injectable()
export class CourtSuggestionsService {
  private readonly logger = new Logger(CourtSuggestionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly geminiService: GeminiService
  ) {}

  async getSuggestedPlayers(
    id: string,
    topCount?: number,
    useAi: boolean = false,
    language?: Language,
    matchType?: MatchType
  ) {
    const court = await this.prisma.court.findUnique({
      where: { id },
      include: {
        session: true,
      },
    });

    if (!court) {
      throw new NotFoundException('Court not found');
    }

    if (court.session.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Cannot get suggested players for a session that is not in progress'
      );
    }

    const effectiveMatchType: MatchType =
      matchType || court.session.defaultMatchType || 'DOUBLES';
    const isSingles = effectiveMatchType === 'SINGLES';
    const minPlayers = isSingles ? 2 : 4;

    if (topCount !== undefined && topCount < minPlayers) {
      throw new BadRequestException(`topCount must be at least ${minPlayers}`);
    }

    // Players already booked into another court's next match are still
    // WAITING, but suggesting them would just be rejected on confirm.
    const bookedElsewhere = await findPlayersBookedElsewhere(
      this.prisma,
      court.sessionId,
      id
    );

    const waitingPlayers = await this.prisma.player.findMany({
      where: {
        sessionId: court.sessionId,
        status: 'WAITING',
        ...(bookedElsewhere.size > 0
          ? { id: { notIn: [...bookedElsewhere.keys()] } }
          : {}),
      },
      // `currentWaitTime` is a stored counter that no longer advances on its
      // own (see wait-time.utils.ts) — order by `waitingSince` instead, or
      // this matchmaking pick stops being longest-wait-first.
      orderBy: {
        waitingSince: 'asc',
      },
      take: topCount || undefined,
    });

    if (waitingPlayers.length < minPlayers) {
      throw new BadRequestException(
        'Not enough waiting players to start a match'
      );
    }

    // Use AI-powered suggestions if requested (doubles only)
    if (useAi && !isSingles) {
      this.logger.log(
        '[AI Suggestion] useAi=true, attempting AI-powered suggestions...'
      );
      try {
        const aiResult = await this.getAiSuggestedPlayers(
          waitingPlayers,
          language || DEFAULT_LANGUAGE
        );
        this.logger.log(
          '[AI Suggestion] Success! aiReason:',
          aiResult.aiReason
        );
        return aiResult;
      } catch (error) {
        this.logger.error(
          '[AI Suggestion] Failed, falling back to standard algorithm:',
          error
        );
        // Fall back to standard algorithm if AI fails
      }
    }

    // Singles: find 2 best-matched players
    if (isSingles) {
      const balancedSingles = this.findBalancedSingles(waitingPlayers);
      if (!balancedSingles) {
        throw new BadRequestException('Could not find balanced singles match');
      }

      const player1Score = this.getLevelScore(balancedSingles.player1.level);
      const player2Score = this.getLevelScore(balancedSingles.player2.level);

      return {
        pair1: {
          players: [balancedSingles.player1],
          totalLevelScore: player1Score,
        },
        pair2: {
          players: [balancedSingles.player2],
          totalLevelScore: player2Score,
        },
        scoreDifference: Math.abs(player1Score - player2Score),
        totalPlayersConsidered: waitingPlayers.length,
        usedAi: false,
      };
    }

    // Doubles: Standard algorithm
    const balancedPairs = this.findBalancedPairs(waitingPlayers);

    if (!balancedPairs) {
      throw new BadRequestException('Could not find balanced pairs');
    }

    const pair1TotalScore: number = balancedPairs.pair1.reduce(
      (sum: number, player) => sum + this.getLevelScore(player.level),
      0
    );
    const pair2TotalScore: number = balancedPairs.pair2.reduce(
      (sum: number, player) => sum + this.getLevelScore(player.level),
      0
    );

    return {
      pair1: {
        players: balancedPairs.pair1,
        totalLevelScore: pair1TotalScore,
      },
      pair2: {
        players: balancedPairs.pair2,
        totalLevelScore: pair2TotalScore,
      },
      scoreDifference: Math.abs(pair1TotalScore - pair2TotalScore),
      totalPlayersConsidered: waitingPlayers.length,
      usedAi: false,
    };
  }

  private async getAiSuggestedPlayers(
    waitingPlayers: Player[],
    language: Language = DEFAULT_LANGUAGE
  ) {
    const playersList = waitingPlayers
      .map(
        (p, i) =>
          `${i + 1}. ID:${p.id} - ${p.name || `Player ${p.playerNumber}`} (Skill: ${p.level ? LEVEL_SHORT_LABELS[p.level] : 'Unknown'}, Wait: ${p.totalWaitTime}s, Matches: ${p.matchesPlayed}, Desire: ${p.desire || 'None'})`
      )
      .join('\n');

    const prompt = `
You are a smart racket-sport match coordinator. Analyze the following waiting players and suggest the BEST 4 players to create a fair and enjoyable doubles match.

Waiting Players:
${playersList}

Consider these factors in order of priority:
1. Wait time fairness - players waiting longer should play first
2. Skill level balance - teams should be evenly matched
3. Player preferences (desire field) - respect if they want to play with specific people
4. Match history - avoid always pairing same players

Skill labels:
- 1 = Yếu
- 2 = TBY
- 3 = TB-
- 4 = TB
- 5 = TB+
- 6 = Khá
- 7 = BC
- 8 = CN

In the "reason" field, always refer to player skill with the short labels above (Yếu, TBY, TB-, TB, TB+, Khá, BC, CN). Do NOT use numeric labels like "Level 5", "Cấp 5", or "等级 5".

Return ONLY a raw JSON object in this exact format:
{
  "selectedPlayerIds": ["id1", "id2", "id3", "id4"],
  "pair1Ids": ["id1", "id2"],
  "pair2Ids": ["id3", "id4"],
  "reason": "Brief explanation of why these players were selected and paired this way"
}
    `;

    const responseText = await this.geminiService.generateText(
      prompt,
      language
    );
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);

    if (!jsonMatch) {
      throw new Error('AI did not return valid JSON');
    }

    interface AiMatchSuggestion {
      selectedPlayerIds: string[];
      pair1Ids: string[];
      pair2Ids: string[];
      reason: string;
    }

    const aiResult = JSON.parse(jsonMatch[0]) as AiMatchSuggestion;

    // Find the selected players from the waiting list
    const pair1Players = waitingPlayers.filter((p) =>
      aiResult.pair1Ids.includes(p.id)
    );
    const pair2Players = waitingPlayers.filter((p) =>
      aiResult.pair2Ids.includes(p.id)
    );

    if (pair1Players.length !== 2 || pair2Players.length !== 2) {
      throw new Error('AI returned invalid player selection');
    }

    const pair1TotalScore = pair1Players.reduce(
      (sum, player) => sum + this.getLevelScore(player.level),
      0
    );
    const pair2TotalScore = pair2Players.reduce(
      (sum, player) => sum + this.getLevelScore(player.level),
      0
    );

    return {
      pair1: {
        players: pair1Players,
        totalLevelScore: pair1TotalScore,
      },
      pair2: {
        players: pair2Players,
        totalLevelScore: pair2TotalScore,
      },
      scoreDifference: Math.abs(pair1TotalScore - pair2TotalScore),
      totalPlayersConsidered: waitingPlayers.length,
      usedAi: true,
      aiReason: aiResult.reason,
    };
  }

  // Helper functions
  private getLevelScore(level: number | null): number {
    const intermediateRank = getLevelRank(4) ?? 3;
    if (!level) return intermediateRank;
    return getLevelRank(level) ?? intermediateRank;
  }

  private findBalancedPairs(players: { level: number | null }[]): {
    pair1: { level: number | null }[];
    pair2: { level: number | null }[];
  } | null {
    if (players.length < 4) return null;

    let bestPairs: {
      pair1: { level: number | null }[];
      pair2: { level: number | null }[];
    } | null = null;
    let smallestDifference = Infinity;

    for (let i = 0; i < players.length - 3; i++) {
      for (let j = i + 1; j < players.length - 2; j++) {
        for (let k = j + 1; k < players.length - 1; k++) {
          for (let l = k + 1; l < players.length; l++) {
            const fourPlayers = [
              players[i],
              players[j],
              players[k],
              players[l],
            ];

            const combinations = [
              {
                pair1: [fourPlayers[0], fourPlayers[1]],
                pair2: [fourPlayers[2], fourPlayers[3]],
              },
              {
                pair1: [fourPlayers[0], fourPlayers[2]],
                pair2: [fourPlayers[1], fourPlayers[3]],
              },
              {
                pair1: [fourPlayers[0], fourPlayers[3]],
                pair2: [fourPlayers[1], fourPlayers[2]],
              },
            ];

            for (const combo of combinations) {
              const pair1Score =
                this.getLevelScore(combo.pair1[0].level) +
                this.getLevelScore(combo.pair1[1].level);
              const pair2Score =
                this.getLevelScore(combo.pair2[0].level) +
                this.getLevelScore(combo.pair2[1].level);
              const difference = Math.abs(pair1Score - pair2Score);

              if (difference < smallestDifference) {
                smallestDifference = difference;
                bestPairs = combo;
              }
            }
          }
        }
      }
    }

    return bestPairs;
  }

  private findBalancedSingles(players: { level: number | null }[]): {
    player1: { level: number | null };
    player2: { level: number | null };
  } | null {
    if (players.length < 2) return null;

    let bestMatch: {
      player1: { level: number | null };
      player2: { level: number | null };
    } | null = null;
    let smallestDifference = Infinity;

    for (let i = 0; i < players.length - 1; i++) {
      for (let j = i + 1; j < players.length; j++) {
        const score1 = this.getLevelScore(players[i].level);
        const score2 = this.getLevelScore(players[j].level);
        const difference = Math.abs(score1 - score2);

        if (difference < smallestDifference) {
          smallestDifference = difference;
          bestMatch = { player1: players[i], player2: players[j] };
        }
      }
    }

    return bestMatch;
  }
}
