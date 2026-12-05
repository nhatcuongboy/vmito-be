import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  SessionsGateway,
  SessionEventType,
} from '../../sessions/sessions.gateway';
import { NotificationsService } from '../../notifications/notifications.service';
import { type PromotedPreSelection } from '../court-pre-selection.helper';
import { CallableCourt } from '../court.types';

/** Court calls: telling selected players to go to a court (socket + push) and cancelling those calls. */
@Injectable()
export class CourtCallsService {
  private readonly logger = new Logger(CourtCallsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => SessionsGateway))
    private readonly sessionsGateway: SessionsGateway,
    private readonly notificationsService: NotificationsService
  ) {}

  /**
   * Calls the players of a court that just became READY.
   *
   * Every path that fills a court must go through here, or the players on it
   * are never called: the court-call modal, spoken announcement and push are
   * all driven by this.
   */
  /**
   * Gives players moved onto a court from its pre-selected list the same call
   * as a manual selection; without it only the first match of a session ever
   * calls anyone.
   * Best-effort: the move already happened, so a failed announcement must not
   * turn into a failed request.
   */
  async announcePromotedPreSelections(
    sessionId: string,
    hostId: string,
    sessionName: string,
    promoted: PromotedPreSelection[]
  ) {
    for (const { courtId, playerIds } of promoted) {
      try {
        const promotedCourt = await this.prisma.court.findUniqueOrThrow({
          where: { id: courtId },
          select: { courtName: true, courtNumber: true },
        });
        await this.announcePlayersSelected(
          {
            id: courtId,
            sessionId,
            hostId,
            sessionName,
            courtName: promotedCourt.courtName,
            courtNumber: promotedCourt.courtNumber,
          },
          playerIds
        );
      } catch (error) {
        this.logger.error(
          `Failed to announce pre-selected players of court ${courtId}`,
          error
        );
      }
    }
  }

  async announcePlayersSelected(court: CallableCourt, playerIds: string[]) {
    // Emit realtime event with playerIds so clients can filter relevant notifications
    this.sessionsGateway.notifyEvent(
      court.sessionId,
      SessionEventType.PLAYERS_SELECTED,
      { courtId: court.id, playerIds }
    );

    const recipients = await this.findCallRecipients(court, playerIds);
    const courtDisplayName = court.courtName || `Sân ${court.courtNumber}`;

    // Also emit to each selected player's user room so the court-call modal
    // shows even when the player is not on the session page.
    for (const userId of recipients) {
      this.sessionsGateway.notifyUser(
        userId,
        SessionEventType.PLAYERS_SELECTED,
        {
          sessionId: court.sessionId,
          courtId: court.id,
          courtName: courtDisplayName,
          courtNumber: court.courtNumber,
          playerIds,
        }
      );
    }

    // The push reaches players whose app is backgrounded or closed, where the
    // socket event above never arrives. It also leaves a feed entry. Off the
    // request path: the host must not wait on FCM to see the court update.
    void this.pushCourtCall(court, courtDisplayName, recipients).catch(
      (error) =>
        this.logger.error(
          `Failed to push court call for court ${court.id}`,
          error
        )
    );
  }

  /**
   * Tells the players of a court that was just emptied that their call is
   * off, so an open call dialog and its spoken repeats stop. Its own event
   * rather than a user-targeted `players_deselected`: that name already means
   * "refetch" to every screen that listens for it.
   */
  async cancelCourtCall(court: CallableCourt, playerIds: string[]) {
    const recipients = await this.findCallRecipients(court, playerIds);
    for (const userId of recipients) {
      this.sessionsGateway.notifyUser(
        userId,
        SessionEventType.COURT_CALL_CANCELLED,
        { sessionId: court.sessionId, courtId: court.id }
      );
    }
  }

  /** Linked accounts of [playerIds]; the host is never called to a court. */
  private async findCallRecipients(
    court: CallableCourt,
    playerIds: string[]
  ): Promise<string[]> {
    const players = await this.prisma.player.findMany({
      where: { id: { in: playerIds }, userId: { not: null } },
      select: { userId: true },
    });
    return players
      .map((p) => p.userId)
      .filter(
        (userId): userId is string => !!userId && userId !== court.hostId
      );
  }

  private async pushCourtCall(
    court: CallableCourt,
    courtDisplayName: string,
    userIds: string[]
  ) {
    // The `players_selected` action is what the push templates, the app and
    // the web feed already localise; `courtNumber` routes the push onto the
    // time-sensitive court-call channel.
    await Promise.allSettled(
      userIds.map((userId) =>
        this.notificationsService.createForUser(
          userId,
          'SESSION',
          'Your turn!',
          `Please go to ${courtDisplayName}. Your match is starting soon.`,
          {
            action: 'players_selected',
            userId,
            sessionId: court.sessionId,
            sessionName: court.sessionName,
            courtId: court.id,
            courtName: courtDisplayName,
            courtNumber: court.courtNumber,
          }
        )
      )
    );
  }
}
