import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  VenueRentalEventType,
  VenueRentalPaymentMethod,
  VenueRentalStatus,
  VenueRentalTransactionDirection,
  VenueRentalTransactionPurpose,
  VenueRentalTransactionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import {
  RecordRentalCashPaymentDto,
  RejectRentalPaymentDto,
  SubmitRentalPaymentDto,
} from '../dto/venue-rental-payment.dto';
import { RentalPaymentCoreService } from './rental-payment-core.service';
import { RentalRefundsService } from './rental-refunds.service';
import { calculateRentalRefund } from '../rental-payment-policy';

/** Payment summary and the payment flow: submit, record cash, approve and reject. */
@Injectable()
export class RentalPaymentTransactionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly core: RentalPaymentCoreService,
    private readonly refunds: RentalRefundsService
  ) {}

  async getSummary(id: string, userId: string, role: string) {
    const request = await this.prisma.venueRentalRequest.findUnique({
      where: { id },
      include: {
        transactions: {
          orderBy: { createdAt: 'asc' },
          include: {
            submittedBy: { select: { id: true, name: true, image: true } },
            processedBy: { select: { id: true, name: true, image: true } },
          },
        },
      },
    });
    if (!request) throw new NotFoundException('Venue rental request not found');
    await this.core.assertRequestAccess(request, userId, role);
    const approvedIn = this.core.sumTransactions(
      request.transactions,
      undefined,
      VenueRentalTransactionStatus.APPROVED,
      VenueRentalTransactionDirection.IN
    );
    const depositPaid = this.core.sumTransactions(
      request.transactions,
      VenueRentalTransactionPurpose.DEPOSIT,
      VenueRentalTransactionStatus.APPROVED
    );
    const balancePaid = this.core.sumTransactions(
      request.transactions,
      VenueRentalTransactionPurpose.BALANCE,
      VenueRentalTransactionStatus.APPROVED
    );
    const refunded = this.core.sumTransactions(
      request.transactions,
      VenueRentalTransactionPurpose.REFUND,
      VenueRentalTransactionStatus.APPROVED
    );
    const now = new Date();
    const balanceRequired = request.balanceAmount || 0;
    const balanceStatus =
      balancePaid >= balanceRequired
        ? 'PAID'
        : request.balanceDueAt && request.balanceDueAt <= now
          ? 'OVERDUE'
          : request.transactions.some(
                (item) =>
                  item.purpose === VenueRentalTransactionPurpose.BALANCE &&
                  item.status === VenueRentalTransactionStatus.SUBMITTED
              )
            ? 'SUBMITTED'
            : 'UNPAID';
    // A proof approved after a completed refund adds a second one.
    const createdRefund = request.transactions
      .filter(
        (item) =>
          item.purpose === VenueRentalTransactionPurpose.REFUND &&
          item.status !== VenueRentalTransactionStatus.CANCELLED
      )
      .reduce((sum, item) => sum + item.amount, 0);
    const refundEstimate =
      request.status === VenueRentalStatus.CANCELLED && createdRefund
        ? createdRefund
        : request.confirmedStartTime && request.paymentRefundCutoffHours != null
          ? calculateRentalRefund(
              approvedIn,
              true,
              request.confirmedStartTime,
              now,
              request.paymentRefundCutoffHours,
              request.paymentRefundBeforePercent || 0,
              request.paymentRefundAfterPercent || 0
            )
          : 0;
    return {
      rentalRequestId: id,
      status: request.status,
      currency: request.confirmedCurrency || 'VND',
      totalAmount: request.confirmedAmount || 0,
      depositAmount: request.depositAmount || 0,
      depositPaid,
      depositDueAt: request.depositDueAt,
      balanceAmount: balanceRequired,
      balancePaid,
      balanceDueAt: request.balanceDueAt,
      balanceStatus,
      totalPaid: approvedIn,
      refunded,
      outstanding: Math.max(
        0,
        (request.confirmedAmount || 0) -
          approvedIn +
          request.transactions
            .filter(
              (transaction) =>
                transaction.isAdjustment &&
                transaction.status !== VenueRentalTransactionStatus.CANCELLED
            )
            .reduce((sum, transaction) => sum + transaction.amount, 0)
      ),
      refundEstimate,
      recipient: {
        bankName: request.paymentBankName,
        bankAccountNumber: request.paymentBankAccountNumber,
        bankAccountName: request.paymentBankAccountName,
        qrUrl: request.paymentQrUrl,
        qrPublicId: request.paymentQrPublicId,
      },
      transactions: request.transactions,
    };
  }

  async submitPayment(id: string, dto: SubmitRentalPaymentDto, userId: string) {
    if (dto.purpose === VenueRentalTransactionPurpose.REFUND) {
      throw new BadRequestException('Renters cannot submit refunds');
    }
    const request = await this.core.getRequest(id);
    if (request.requesterId !== userId) {
      throw new ForbiddenException('Rental requester access required');
    }
    const payment = await this.prisma.$transaction(async (tx) => {
      await this.core.lockRequest(tx, id);
      const locked = await tx.venueRentalRequest.findUnique({ where: { id } });
      if (!locked)
        throw new NotFoundException('Venue rental request not found');
      this.core.assertPayable(locked, dto.purpose);
      await this.core.assertAmountAvailable(
        tx,
        locked,
        dto.purpose,
        dto.amount,
        true
      );
      const created = await tx.venueRentalTransaction.create({
        data: {
          requestId: id,
          purpose: dto.purpose,
          direction: VenueRentalTransactionDirection.IN,
          method: VenueRentalPaymentMethod.BANK_TRANSFER,
          status: VenueRentalTransactionStatus.SUBMITTED,
          amount: dto.amount,
          currency: locked.confirmedCurrency || 'VND',
          proofUrl: dto.proofUrl.trim(),
          proofPublicId: dto.proofPublicId?.trim() || null,
          notes: dto.notes?.trim() || null,
          submittedByUserId: userId,
          submittedAt: new Date(),
        },
      });
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.PAYMENT_SUBMITTED,
        {
          paymentId: created.id,
          purpose: created.purpose,
          amount: created.amount,
        }
      );
      return created;
    });
    this.core.logPayment('submitted', payment);
    await this.core.notifyManagers(
      request.venueId,
      'Có giao dịch thuê sân mới',
      'Người thuê đã gửi chứng từ thanh toán.',
      id,
      `payment:${payment.id}:submitted`,
      'rental_payment_submitted'
    );
    return payment;
  }

  async recordCash(
    id: string,
    dto: RecordRentalCashPaymentDto,
    userId: string,
    role: string
  ) {
    if (dto.purpose === VenueRentalTransactionPurpose.REFUND) {
      throw new BadRequestException('Use the refund completion endpoint');
    }
    const request = await this.core.getRequest(id);
    await this.access.assertManager(request.venueId, userId, role);
    const result = await this.prisma.$transaction(async (tx) => {
      await this.core.lockRequest(tx, id);
      const locked = await tx.venueRentalRequest.findUnique({ where: { id } });
      if (!locked)
        throw new NotFoundException('Venue rental request not found');
      this.core.assertPayable(locked, dto.purpose);
      await this.core.assertAmountAvailable(
        tx,
        locked,
        dto.purpose,
        dto.amount,
        false
      );
      const now = new Date();
      const payment = await tx.venueRentalTransaction.create({
        data: {
          requestId: id,
          purpose: dto.purpose,
          direction: VenueRentalTransactionDirection.IN,
          method: VenueRentalPaymentMethod.CASH,
          status: VenueRentalTransactionStatus.APPROVED,
          amount: dto.amount,
          currency: locked.confirmedCurrency || 'VND',
          notes: dto.notes?.trim() || null,
          submittedByUserId: userId,
          processedByUserId: userId,
          submittedAt: now,
          approvedAt: now,
        },
      });
      const confirmed = await this.core.confirmIfDepositSatisfied(
        tx,
        locked,
        userId
      );
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.PAYMENT_APPROVED,
        {
          paymentId: payment.id,
          purpose: payment.purpose,
          amount: payment.amount,
        }
      );
      return { payment, confirmed };
    });
    this.core.logPayment('approved', result.payment);
    await this.core.notifyRequester(
      request.requesterId,
      result.confirmed
        ? 'Đặt cọc đã được duyệt'
        : 'Thanh toán đã được ghi nhận',
      result.confirmed
        ? 'Lịch thuê sân của bạn đã được xác nhận.'
        : 'Quản lý sân đã ghi nhận thanh toán tiền mặt.',
      id,
      `payment:${result.payment.id}:cash-approved`,
      result.confirmed ? 'rental_deposit_approved' : 'rental_payment_recorded'
    );
    return result.payment;
  }

  async approvePayment(
    id: string,
    paymentId: string,
    userId: string,
    role: string
  ) {
    const request = await this.core.getRequest(id);
    await this.access.assertManager(request.venueId, userId, role);
    const result = await this.prisma.$transaction(async (tx) => {
      await this.core.lockRequest(tx, id);
      const payment = await tx.venueRentalTransaction.findFirst({
        where: { id: paymentId, requestId: id },
      });
      const locked = await tx.venueRentalRequest.findUnique({ where: { id } });
      if (!payment || !locked) throw new NotFoundException('Payment not found');
      if (
        payment.status !== VenueRentalTransactionStatus.SUBMITTED &&
        payment.status !== VenueRentalTransactionStatus.PENDING
      ) {
        throw this.core.conflict(
          'PAYMENT_ALREADY_PROCESSED',
          'Payment has already been processed'
        );
      }
      // The booking can end while its proof waits. The money still arrived, so
      // approving it records the payment and what is owed back.
      const isCancelled =
        locked.status === VenueRentalStatus.CANCELLED &&
        payment.direction === VenueRentalTransactionDirection.IN;
      if (!isCancelled) {
        this.core.assertPayable(
          locked,
          payment.purpose,
          payment.submittedAt ?? undefined
        );
      }
      await this.core.assertAmountAvailable(
        tx,
        locked,
        payment.purpose,
        payment.amount,
        false,
        payment.id
      );
      const changed = await tx.venueRentalTransaction.updateMany({
        where: {
          id: payment.id,
          status: {
            in: [
              VenueRentalTransactionStatus.SUBMITTED,
              VenueRentalTransactionStatus.PENDING,
            ],
          },
        },
        data: {
          status: VenueRentalTransactionStatus.APPROVED,
          processedByUserId: userId,
          approvedAt: new Date(),
        },
      });
      if (!changed.count) {
        throw this.core.conflict(
          'PAYMENT_ALREADY_PROCESSED',
          'Payment has already been processed'
        );
      }
      const confirmed = await this.core.confirmIfDepositSatisfied(
        tx,
        locked,
        userId
      );
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.PAYMENT_APPROVED,
        {
          paymentId: payment.id,
          purpose: payment.purpose,
          amount: payment.amount,
        }
      );
      const refund = isCancelled
        ? await this.refunds.createRefundForCancellation(
            tx,
            locked,
            locked.cancelledByUserId !== null &&
              locked.cancelledByUserId === locked.requesterId,
            locked.cancelledAt ?? new Date(),
            userId
          )
        : null;
      return {
        payment: await tx.venueRentalTransaction.findUniqueOrThrow({
          where: { id: payment.id },
        }),
        confirmed,
        refund,
      };
    });
    this.core.logPayment('approved', result.payment);
    if (result.refund) {
      await this.core.notifyManagers(
        request.venueId,
        'Có khoản hoàn tiền thuê sân cần xử lý',
        'Booking đã hủy có khoản hoàn tiền đang chờ xử lý.',
        id,
        `payment:${paymentId}:refund-required`,
        'rental_refund_required'
      );
    }
    await this.core.notifyRequester(
      request.requesterId,
      result.confirmed ? 'Đặt cọc đã được duyệt' : 'Thanh toán đã được duyệt',
      result.confirmed
        ? 'Lịch thuê sân của bạn đã được xác nhận.'
        : 'Giao dịch thuê sân của bạn đã được duyệt.',
      id,
      `payment:${paymentId}:approved`,
      result.confirmed ? 'rental_deposit_approved' : 'rental_payment_approved'
    );
    return result.payment;
  }

  async rejectPayment(
    id: string,
    paymentId: string,
    dto: RejectRentalPaymentDto,
    userId: string,
    role: string
  ) {
    const request = await this.core.getRequest(id);
    await this.access.assertManager(request.venueId, userId, role);
    const payment = await this.prisma.$transaction(async (tx) => {
      await this.core.lockRequest(tx, id);
      const existing = await tx.venueRentalTransaction.findFirst({
        where: { id: paymentId, requestId: id },
      });
      if (!existing) throw new NotFoundException('Payment not found');
      const changed = await tx.venueRentalTransaction.updateMany({
        where: {
          id: paymentId,
          status: {
            in: [
              VenueRentalTransactionStatus.SUBMITTED,
              VenueRentalTransactionStatus.PENDING,
            ],
          },
        },
        data: {
          status: VenueRentalTransactionStatus.REJECTED,
          processedByUserId: userId,
          rejectedAt: new Date(),
          notes: dto.reason.trim(),
        },
      });
      if (!changed.count) {
        throw this.core.conflict(
          'PAYMENT_ALREADY_PROCESSED',
          'Payment has already been processed'
        );
      }
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.PAYMENT_REJECTED,
        { paymentId, purpose: existing.purpose, amount: existing.amount }
      );
      return tx.venueRentalTransaction.findUniqueOrThrow({
        where: { id: paymentId },
      });
    });
    this.core.logPayment('rejected', payment);
    await this.core.notifyRequester(
      request.requesterId,
      'Chứng từ thanh toán bị từ chối',
      dto.reason.trim(),
      id,
      `payment:${paymentId}:rejected`,
      'rental_payment_rejected',
      { reason: dto.reason.trim() }
    );
    return payment;
  }
}
