import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { FeeType, PaymentStatus, RegistrationStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionAccessService } from '../../common/session-access/session-access.service';
import { PAYMENT_WITH_PLAYER_SELECT } from '../payment-selects.constant';

/** The payments of one session: lists, totals and the even split. */
@Injectable()
export class SessionPaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: SessionAccessService
  ) {}

  // Get all payments for a session (host view)
  async findBySession(
    sessionId: string,
    userId: string,
    status?: PaymentStatus,
    role?: string
  ) {
    // Verify user is the host
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { id: true, hostId: true, status: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.access.assertAccess(session, userId, role, 'FINANCE');

    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        sessionId,
        ...(status ? { status } : {}),
        // Only bill slots the host has approved: pending join requests and
        // rejected players must not show up as income (records may already
        // exist for them from before approval / before being rejected).
        player: { registrationStatus: RegistrationStatus.APPROVED },
      },
      select: PAYMENT_WITH_PLAYER_SELECT,
      orderBy: { createdAt: 'asc' },
    });

    // Calculate stats
    const stats = {
      total: payments.length,
      pending: payments.filter((p) => p.status === PaymentStatus.PENDING)
        .length,
      submitted: payments.filter((p) => p.status === PaymentStatus.SUBMITTED)
        .length,
      approved: payments.filter((p) => p.status === PaymentStatus.APPROVED)
        .length,
      rejected: payments.filter((p) => p.status === PaymentStatus.REJECTED)
        .length,
      totalAmount: payments.reduce((sum, p) => sum + p.amount, 0),
      paidAmount: payments
        .filter((p) => p.status === PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
    };

    return { payments, stats };
  }

  // Get player's payments for a session
  async findMyPayments(sessionId: string, userId: string) {
    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        sessionId,
        OR: [{ player: { userId } }, { registeredByUserId: userId }],
      },
      select: PAYMENT_WITH_PLAYER_SELECT,
      orderBy: { createdAt: 'asc' },
    });

    return payments;
  }

  // Set split amount for a session (SPLIT_EVENLY fee type)
  async setSplitAmount(
    sessionId: string,
    totalAmount: number,
    userId: string,
    role?: string
  ) {
    // Verify session exists and user is the host
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { id: true, hostId: true, status: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.access.assertAccess(
      session,
      userId,
      role,
      'SESSION',
      'payment.split'
    );

    // Verify session has SPLIT_EVENLY fee config
    const feeConfig = await this.prisma.sessionFeeConfig.findUnique({
      where: { sessionId },
      select: { feeType: true },
    });

    if (!feeConfig) {
      throw new NotFoundException('Fee config not found');
    }

    if (feeConfig.feeType !== FeeType.SPLIT_EVENLY) {
      throw new BadRequestException(
        'Can only set split amount for SPLIT_EVENLY fee type'
      );
    }

    // isJoined is only set by join-by-code, so counting it left out every
    // host-added and self-registered player.
    const playerCount = await this.prisma.player.count({
      where: {
        sessionId,
        registrationStatus: RegistrationStatus.APPROVED,
      },
    });

    if (playerCount === 0) {
      throw new BadRequestException('No players in session');
    }

    // Calculate amount per player
    const amountPerPlayer = Math.ceil(totalAmount / playerCount);

    // Update fee config
    await this.prisma.sessionFeeConfig.update({
      where: { sessionId },
      data: {
        splitTotal: totalAmount,
        splitPerPlayer: amountPerPlayer,
        splitMaleAmount: null,
        splitFemaleAmount: null,
      },
    });

    // Update what is still owed; collected money and club fees stay as billed
    await this.prisma.paymentRecord.updateMany({
      where: {
        sessionId,
        splitLocked: false,
        status: { not: PaymentStatus.APPROVED },
        player: {
          registrationStatus: RegistrationStatus.APPROVED,
          clubFeeApplied: false,
        },
      },
      data: { amount: amountPerPlayer },
    });

    // Return updated payments
    return this.prisma.paymentRecord.findMany({
      where: { sessionId },
      select: PAYMENT_WITH_PLAYER_SELECT,
      orderBy: { createdAt: 'asc' },
    });
  }

  // Get payment statistics for a session
  async getSessionStats(sessionId: string, userId: string, role?: string) {
    // Verify session exists
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { id: true, hostId: true, status: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.access.assertAccess(session, userId, role, 'FINANCE');

    // Get all payments for session
    const payments = await this.prisma.paymentRecord.findMany({
      where: { sessionId },
      select: {
        id: true,
        amount: true,
        status: true,
      },
    });

    // Calculate stats
    const stats = {
      totalPlayers: payments.length,
      totalAmount: payments.reduce((sum, p) => sum + p.amount, 0),
      paidAmount: payments
        .filter((p) => p.status === PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
      pendingAmount: payments
        .filter((p) => p.status !== PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
      pendingCount: payments.filter((p) => p.status === PaymentStatus.PENDING)
        .length,
      submittedCount: payments.filter(
        (p) => p.status === PaymentStatus.SUBMITTED
      ).length,
      approvedCount: payments.filter((p) => p.status === PaymentStatus.APPROVED)
        .length,
      rejectedCount: payments.filter((p) => p.status === PaymentStatus.REJECTED)
        .length,
    };

    return stats;
  }
}
