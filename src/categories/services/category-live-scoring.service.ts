import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { Prisma, SportType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  TournamentsGateway,
  TournamentEventType,
} from '../../tournaments/realtime/tournaments.gateway';
import { UpdateMatchScoreDto } from '../dto/update-match-score.dto';
import { UpdatePickleballServeDto } from '../dto/update-pickleball-serve.dto';
import { UpdateSetScoreDto } from '../dto/update-set-score.dto';
import {
  applyDelta,
  rebuildFromLog,
  buildScoreString,
  totalsFromSets,
  MatchAlreadyDecidedError,
  ScoringSet,
  PointLogEntry,
  isSetComplete,
  deriveServeState,
} from '../scoring/badminton-scoring';
import {
  normalizeMatchForBroadcast,
  NormalizableMatch,
} from '../scoring/normalize-match';
import { MATCH_SCORING_INCLUDE } from '../scoring/match-include';
import {
  isDoublesMatch,
  isPickleballDoubles,
  matchFormatOf,
  parsePointLog,
  parseSets,
  scoringRulesOf,
} from '../scoring/match-rules';
import { CategoryAccessService } from './category-access.service';

/**
 * Point-by-point live scoring for host / admin / assigned referee: score
 * deltas, undo, set rewrites and pickleball serve, each persisted under the
 * `scoreVersion` optimistic lock and broadcast to the tournament room.
 */
@Injectable()
export class CategoryLiveScoringService {
  constructor(
    private prisma: PrismaService,
    private tournamentsGateway: TournamentsGateway,
    private categoryAccess: CategoryAccessService
  ) {}

  /** Point-by-point live score update (+1 / -1) by host/admin/assigned referee. */
  async updateMatchScore(
    id: string,
    dto: UpdateMatchScoreDto,
    userId: string,
    role?: string
  ) {
    const match = await this.categoryAccess.getMatchForScoring(
      id,
      userId,
      role
    );
    if (match.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Score can only be updated while the match is in progress'
      );
    }

    const isDoubles = isDoublesMatch(match);
    const format = matchFormatOf(match);
    const rules = scoringRulesOf(match);
    const sets = parseSets(match.sets);
    const log = parsePointLog(match.pointLog);

    let newLog: PointLogEntry[];
    if (dto.delta === 1) {
      // Validate the point is allowed (throws if the match is already decided).
      try {
        applyDelta(sets, dto.side, 1, format, isDoubles, rules);
      } catch (e) {
        if (e instanceof MatchAlreadyDecidedError) {
          throw new BadRequestException(
            'Match is already decided. End the match or undo a point.'
          );
        }
        throw e;
      }
      const landingSetNumber =
        sets.length > 0 ? sets[sets.length - 1].setNumber : 1;
      newLog = [...log, { side: dto.side, setNumber: landingSetNumber }];
    } else {
      // Correction: drop the most recent point scored by that side.
      newLog = [...log];
      for (let i = newLog.length - 1; i >= 0; i--) {
        if (newLog[i].side === dto.side) {
          newLog.splice(i, 1);
          break;
        }
      }
    }

    const newSets = rebuildFromLog(newLog, format, isDoubles, rules);
    return this.persistAndBroadcastScore(
      match,
      newSets,
      newLog,
      isDoubles,
      TournamentEventType.TOURNAMENT_MATCH_SCORE_UPDATED,
      { clientId: dto.clientId, seq: dto.seq },
      isPickleballDoubles(match)
    );
  }

  /** Undo the most recent point (any side) by host/admin/assigned referee. */
  async undoLastPoint(id: string, userId: string, role?: string) {
    const match = await this.categoryAccess.getMatchForScoring(
      id,
      userId,
      role
    );
    if (match.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Score can only be updated while the match is in progress'
      );
    }
    const isDoubles = isDoublesMatch(match);
    const format = matchFormatOf(match);
    const rules = scoringRulesOf(match);
    const log = parsePointLog(match.pointLog);
    if (log.length === 0) return match;

    const newLog = log.slice(0, -1);
    const newSets = rebuildFromLog(newLog, format, isDoubles, rules);
    return this.persistAndBroadcastScore(
      match,
      newSets,
      newLog,
      isDoubles,
      TournamentEventType.TOURNAMENT_MATCH_SCORE_UPDATED,
      undefined,
      isPickleballDoubles(match)
    );
  }

  /**
   * Overwrite a single set's score by rewriting the point log. Preserves all
   * entries from earlier sets, synthesises an interleaved sequence for the
   * target set (alternating points so the set never auto-completes early),
   * and discards every entry that belonged to later sets.
   *
   * Only available while the match is IN_PROGRESS so the referee can correct
   * a misclick without ending/restarting the match. Already-finished matches
   * must be edited through the match end/result workflow instead.
   */
  async updateSetScore(
    id: string,
    setNumber: number,
    dto: UpdateSetScoreDto,
    userId: string,
    role?: string
  ) {
    const match = await this.categoryAccess.getMatchForScoring(
      id,
      userId,
      role
    );
    if (match.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Score can only be updated while the match is in progress'
      );
    }

    const isDoubles = isDoublesMatch(match);
    const format = matchFormatOf(match);
    const rules = scoringRulesOf(match);
    const sets = parseSets(match.sets);
    if (sets.length === 0) {
      throw new BadRequestException('Match has no sets yet');
    }
    const latestSetNumber = sets[sets.length - 1].setNumber;
    if (
      !Number.isInteger(setNumber) ||
      setNumber < 1 ||
      setNumber > latestSetNumber
    ) {
      throw new BadRequestException(
        `setNumber must be between 1 and ${latestSetNumber}`
      );
    }

    const { player1Score, player2Score } = dto;
    if (!Number.isInteger(player1Score) || !Number.isInteger(player2Score)) {
      throw new BadRequestException('Scores must be integers');
    }
    if (player1Score < 0 || player2Score < 0) {
      throw new BadRequestException('Scores cannot be negative');
    }
    const maxScore = Math.max(player1Score, player2Score);
    const cap = rules.pointCap ?? Math.max(rules.pointsToWin, maxScore);
    if (player1Score > cap || player2Score > cap) {
      throw new BadRequestException(`Scores cannot exceed cap (${cap})`);
    }
    // Reject impossible cap-cap (both sides win — not a valid set state).
    if (
      rules.pointCap != null &&
      player1Score === rules.pointCap &&
      player2Score === rules.pointCap
    ) {
      throw new BadRequestException('Both sides cannot reach the cap');
    }
    // Past sets must end with a winner; the current (in-progress) set may be
    // any valid score (including 0-0 to reset).
    if (
      setNumber < latestSetNumber &&
      !isSetComplete(player1Score, player2Score, rules)
    ) {
      throw new BadRequestException(
        `Set ${setNumber} is not the current set and must be a completed set score`
      );
    }

    // Preserve entries for sets BEFORE the target, discard the rest.
    const log = parsePointLog(match.pointLog);
    const preserved = log.filter((entry) => entry.setNumber < setNumber);

    // Synthesise points for the target set by interleaving so the set never
    // auto-completes mid-fill (e.g. 21-19 becomes 19 pairs then 2× side1).
    const synthesised: PointLogEntry[] = [];
    const pairs = Math.min(player1Score, player2Score);
    for (let i = 0; i < pairs; i++) {
      synthesised.push({ side: 1, setNumber });
      synthesised.push({ side: 2, setNumber });
    }
    if (player1Score > player2Score) {
      for (let i = 0; i < player1Score - player2Score; i++) {
        synthesised.push({ side: 1, setNumber });
      }
    } else if (player2Score > player1Score) {
      for (let i = 0; i < player2Score - player1Score; i++) {
        synthesised.push({ side: 2, setNumber });
      }
    }

    const newLog = [...preserved, ...synthesised];
    const newSets = rebuildFromLog(newLog, format, isDoubles, rules);

    // Defensive: rebuild should land on the requested score for the target set.
    const rebuiltTarget = newSets.find((s) => s.setNumber === setNumber);
    if (
      !rebuiltTarget ||
      rebuiltTarget.player1Score !== player1Score ||
      rebuiltTarget.player2Score !== player2Score
    ) {
      throw new BadRequestException('Score combination is not reachable');
    }

    return this.persistAndBroadcastScore(
      match,
      newSets,
      newLog,
      isDoubles,
      TournamentEventType.TOURNAMENT_MATCH_SCORE_UPDATED,
      { clientId: dto.clientId, seq: dto.seq },
      isPickleballDoubles(match)
    );
  }

  /**
   * Update the pickleball doubles serve state (serving side + server number).
   * Only valid while a PICKLEBALL doubles match is in progress. Mirrors the
   * live-scoring authorization and broadcast so the public scoreboard updates
   * in realtime. V1 keeps this manual — the referee sets serve on rotation.
   */
  async updatePickleballServe(
    id: string,
    dto: UpdatePickleballServeDto,
    userId: string,
    role?: string
  ) {
    const match = await this.categoryAccess.getMatchForScoring(
      id,
      userId,
      role
    );
    if (match.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        'Serve can only be updated while the match is in progress'
      );
    }
    if (match.category.tournament?.sportType !== SportType.PICKLEBALL) {
      throw new BadRequestException(
        'Serve tracking is only available for pickleball matches'
      );
    }
    if (!isDoublesMatch(match)) {
      throw new BadRequestException(
        'Serve tracking is only available for doubles matches'
      );
    }

    await this.prisma.categoryMatch.update({
      where: { id },
      data: {
        servingSide: dto.servingSide,
        serverNumber: dto.serverNumber,
      },
    });

    const updated = await this.prisma.categoryMatch.findUnique({
      where: { id },
      include: MATCH_SCORING_INCLUDE,
    });
    if (updated) {
      this.broadcastMatch(
        updated,
        TournamentEventType.TOURNAMENT_MATCH_SCORE_UPDATED,
        { clientId: dto.clientId, seq: dto.seq }
      );
    }
    return updated;
  }

  /**
   * Persist a recomputed score with an optimistic-lock guard (scoreVersion),
   * then broadcast the normalized match to the tournament room.
   */
  private async persistAndBroadcastScore(
    match: { id: string; scoreVersion: number },
    newSets: ScoringSet[],
    newLog: PointLogEntry[],
    isDoubles: boolean,
    eventType: TournamentEventType,
    echo?: { clientId?: string; seq?: number },
    pickleballDoubles = false
  ) {
    const totals = totalsFromSets(newSets, isDoubles);
    const scoreStr = buildScoreString(newSets);

    // Pickleball doubles: serve rotation is deterministic from the rally
    // outcomes, so derive it from the (recomputed) point log and persist it in
    // the same write as the score. This keeps the score and the serve dots in
    // a single atomic broadcast — the referee never sets serve by hand, and the
    // public scoreboard updates both together with no extra round-trip.
    const serve = pickleballDoubles ? deriveServeState(newLog) : null;

    const result = await this.prisma.categoryMatch.updateMany({
      where: { id: match.id, scoreVersion: match.scoreVersion },
      data: {
        sets: newSets as unknown as Prisma.InputJsonValue,
        pointLog: newLog as unknown as Prisma.InputJsonValue,
        score: scoreStr,
        player1Score: totals.player1Score,
        player2Score: totals.player2Score,
        player3Score: totals.player3Score ?? null,
        player4Score: totals.player4Score ?? null,
        scoreVersion: { increment: 1 },
        ...(serve
          ? { servingSide: serve.servingSide, serverNumber: serve.serverNumber }
          : {}),
      },
    });
    if (result.count === 0) {
      throw new ConflictException('Score changed concurrently, please retry');
    }

    const updated = await this.prisma.categoryMatch.findUnique({
      where: { id: match.id },
      include: MATCH_SCORING_INCLUDE,
    });
    if (updated) this.broadcastMatch(updated, eventType, echo);
    return updated;
  }

  broadcastMatch(
    match: NormalizableMatch,
    eventType: TournamentEventType,
    echo?: { clientId?: string; seq?: number }
  ) {
    const payload = normalizeMatchForBroadcast(match);
    if (!payload.tournamentId) return;
    this.tournamentsGateway.notifyTournamentEvent(
      payload.tournamentId,
      eventType,
      { match: payload, ...(echo ?? {}) }
    );
  }
}
