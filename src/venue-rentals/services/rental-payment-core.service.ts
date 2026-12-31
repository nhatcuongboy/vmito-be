import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  NotificationType,
  Prisma,
  Role,
  VenueRentalAllocationStatus,
  VenueRentalEventType,
  VenueRentalStatus,
  VenueRentalTransactionDirection,
  VenueRentalTransactionPurpose,
  VenueRentalTransactionStatus,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { areRentalNotificationsMuted } from '../rental-notify-scope';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';

/** Shared payment building blocks: request access, payable/amount checks, ledger sums, events and notifications. */
@Injectable()
export class RentalPaymentCoreService {
  private readonly logger = new Logger(RentalPaymentCoreService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly notifications: NotificationsService
  ) {}

  async getRequest(id: string) {
    const request = await this.prisma.venueRentalRequest.findUnique({
      where: { id },
    });
    if (!request) throw new NotFoundException('Venue rental request not found');
    return request;
  }

  async assertRequestAccess(
    request: { venueId: string; requesterId: string | null },
    userId: string,
    role: string
  ) {
    if (request.requesterId === userId || role === Role.ADMIN) return;
    await this.access.assertManager(request.venueId, userId, role);
  }

  /** [paidAt] is when the money was sent: now, or when its proof came in. */
  assertPayable(
    request: {
      status: VenueRentalStatus;
      depositAmount: number | null;
      balanceAmount: number | null;
      depositDueAt: Date | null;
    },
    purpose: VenueRentalTransactionPurpose,
    paidAt: Date = new Date()
  ) {
    if (purpose === VenueRentalTransactionPurpose.DEPOSIT) {
      if (!request.depositAmount) {
        throw this.conflict('PAYMENT_NOT_REQUIRED', 'Deposit is not required');
      }
      if (
        request.status !== VenueRentalStatus.AWAITING_DEPOSIT ||
        !request.depositDueAt ||
        request.depositDueAt <= paidAt
      ) {
        throw this.conflict('DEPOSIT_EXPIRED', 'Deposit deadline has expired');
      }
      return;
    }
    if (!request.balanceAmount) {
      throw this.conflict('PAYMENT_NOT_REQUIRED', 'Balance is not required');
    }
    if (
      request.status !== VenueRentalStatus.CONFIRMED &&
      request.status !== VenueRentalStatus.COMPLETED
    ) {
      throw this.conflict(
        'PAYMENT_NOT_REQUIRED',
        'Balance can only be paid for a confirmed rental'
      );
    }
  }

  async assertAmountAvailable(
    tx: Prisma.TransactionClient,
    request: {
      id: string;
      depositAmount: number | null;
      balanceAmount: number | null;
    },
    purpose: VenueRentalTransactionPurpose,
    amount: number,
    includeSubmitted: boolean,
    excludeId?: string
  ) {
    const required =
      purpose === VenueRentalTransactionPurpose.DEPOSIT
        ? request.depositAmount || 0
        : request.balanceAmount || 0;
    const statuses = includeSubmitted
      ? [
          VenueRentalTransactionStatus.PENDING,
          VenueRentalTransactionStatus.SUBMITTED,
          VenueRentalTransactionStatus.APPROVED,
        ]
      : [VenueRentalTransactionStatus.APPROVED];
    const paid = await tx.venueRentalTransaction.aggregate({
      where: {
        requestId: request.id,
        purpose,
        status: { in: statuses },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      _sum: { amount: true },
    });
    if ((paid._sum.amount || 0) + amount > required) {
      throw this.conflict(
        'PAYMENT_AMOUNT_EXCEEDED',
        'Payment amount exceeds the outstanding amount'
      );
    }
  }

  async confirmIfDepositSatisfied(
    tx: Prisma.TransactionClient,
    request: {
      id: string;
      status: VenueRentalStatus;
      depositAmount: number | null;
    },
    actorId: string
  ) {
    if (request.status !== VenueRentalStatus.AWAITING_DEPOSIT) return false;
    const approved = await tx.venueRentalTransaction.aggregate({
      where: {
        requestId: request.id,
        purpose: VenueRentalTransactionPurpose.DEPOSIT,
        status: VenueRentalTransactionStatus.APPROVED,
      },
      _sum: { amount: true },
    });
    if ((approved._sum.amount || 0) < (request.depositAmount || 0))
      return false;
    const changed = await tx.venueRentalRequest.updateMany({
      where: { id: request.id, status: VenueRentalStatus.AWAITING_DEPOSIT },
      data: { status: VenueRentalStatus.CONFIRMED, confirmedAt: new Date() },
    });
    if (!changed.count) return false;
    await tx.venueRentalCourtAllocation.updateMany({
      where: {
        requestId: request.id,
        status: VenueRentalAllocationStatus.RESERVED,
      },
      data: { status: VenueRentalAllocationStatus.CONFIRMED, expiresAt: null },
    });
    await tx.venueRentalEvent.create({
      data: {
        requestId: request.id,
        actorId,
        type: VenueRentalEventType.APPROVED,
        fromStatus: VenueRentalStatus.AWAITING_DEPOSIT,
        toStatus: VenueRentalStatus.CONFIRMED,
        payload: { reason: 'DEPOSIT_PAID' },
      },
    });
    return true;
  }

  createEvent(
    tx: Prisma.TransactionClient,
    requestId: string,
    actorId: string | null,
    type: VenueRentalEventType,
    payload?: Prisma.InputJsonObject
  ) {
    return tx.venueRentalEvent.create({
      data: { requestId, actorId, type, payload: payload || Prisma.JsonNull },
    });
  }

  lockRequest(tx: Prisma.TransactionClient, requestId: string) {
    return tx.$queryRawUnsafe(
      'SELECT pg_advisory_xact_lock(hashtext($1))::text AS lock_result',
      `rental-payment:${requestId}`
    );
  }

  sumTransactions(
    transactions: Array<{
      purpose: VenueRentalTransactionPurpose;
      status: VenueRentalTransactionStatus;
      direction: VenueRentalTransactionDirection;
      amount: number;
    }>,
    purpose?: VenueRentalTransactionPurpose,
    status?: VenueRentalTransactionStatus,
    direction?: VenueRentalTransactionDirection
  ) {
    return transactions.reduce(
      (sum, item) =>
        (!purpose || item.purpose === purpose) &&
        (!status || item.status === status) &&
        (!direction || item.direction === direction)
          ? sum + item.amount
          : sum,
      0
    );
  }

  /** Money kept so far: approved payments minus price-drop refunds. */
  async netPaid(tx: Prisma.TransactionClient, requestId: string) {
    const paid = await tx.venueRentalTransaction.aggregate({
      where: {
        requestId,
        direction: VenueRentalTransactionDirection.IN,
        status: VenueRentalTransactionStatus.APPROVED,
      },
      _sum: { amount: true },
    });
    const adjusted = await tx.venueRentalTransaction.aggregate({
      where: {
        requestId,
        isAdjustment: true,
        status: { not: VenueRentalTransactionStatus.CANCELLED },
      },
      _sum: { amount: true },
    });
    return (paid._sum.amount || 0) - (adjusted._sum.amount || 0);
  }

  async notifyManagers(
    venueId: string,
    title: string,
    message: string,
    rentalRequestId: string,
    eventKey: string,
    action: string
  ) {
    if (areRentalNotificationsMuted()) return;
    const managers = await this.prisma.venueManager.findMany({
      where: { venueId },
      select: { userId: true },
    });
    await this.notifications.createManyForUsers(
      managers.map((manager) => manager.userId),
      NotificationType.VENUE_RENTAL,
      title,
      message,
      {
        rentalRequestId,
        venueId,
        manage: true,
        route: 'rental-payment',
        eventKey,
        action,
      },
      eventKey
        ? {
            dedupeKey: (userId) => `venue-rental:${eventKey}:manager:${userId}`,
          }
        : undefined
    );
  }

  notifyRequester(
    userId: string | null,
    title: string,
    message: string,
    rentalRequestId: string,
    eventKey: string,
    action: string,
    extra: Record<string, string | undefined> = {}
  ) {
    if (!userId || areRentalNotificationsMuted()) return Promise.resolve(null);
    return this.notifications.createForUser(
      userId,
      NotificationType.VENUE_RENTAL,
      title,
      message,
      { rentalRequestId, route: 'rental-payment', eventKey, action, ...extra },
      eventKey
        ? {
            dedupeKey: `venue-rental:${eventKey}:requester:${userId}`,
            conflictMode: 'ONCE',
          }
        : undefined
    );
  }

  logPayment(
    event: string,
    payment: { id: string; requestId: string; amount: number; status: string }
  ) {
    this.logger.log(
      JSON.stringify({
        event,
        rentalRequestId: payment.requestId,
        paymentId: payment.id,
        amount: payment.amount,
        status: payment.status,
      })
    );
  }

  conflict(code: string, message: string) {
    return new ConflictException({ code, message });
  }
}
