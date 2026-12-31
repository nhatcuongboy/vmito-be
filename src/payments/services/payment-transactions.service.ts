import { Injectable, NotFoundException } from '@nestjs/common';
import {
  PaymentStatus,
  RegistrationStatus,
  SessionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

/** What players and hosts owe each other across sessions. */
@Injectable()
export class PaymentTransactionsService {
  constructor(private readonly prisma: PrismaService) {}

  // Get transaction summary for player (grouped by host)
  async getPlayerTransactionSummary(userId: string) {
    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        OR: [{ player: { userId } }, { registeredByUserId: userId }],
        player: {
          registrationStatus: RegistrationStatus.APPROVED,
        },
        session: {
          status: { not: SessionStatus.CANCELLED },
          cancelledAt: null,
        },
      },
      select: {
        hostId: true,
        amount: true,
        status: true,
        session: {
          select: {
            host: {
              select: {
                id: true,
                name: true,
                image: true,
              },
            },
          },
        },
      },
    });

    // Group by host
    const hostMap = new Map<
      string,
      {
        hostId: string;
        hostName: string;
        totalSessions: Set<string>;
        totalAmount: number;
        paidAmount: number;
        pendingAmount: number;
      }
    >();

    for (const payment of payments) {
      const hostId = payment.hostId;
      const hostName = payment.session.host.name;

      if (!hostMap.has(hostId)) {
        hostMap.set(hostId, {
          hostId,
          hostName,
          totalSessions: new Set(),
          totalAmount: 0,
          paidAmount: 0,
          pendingAmount: 0,
        });
      }

      const summary = hostMap.get(hostId)!;
      summary.totalSessions.add(payment.hostId);
      summary.totalAmount += payment.amount;

      if (payment.status === PaymentStatus.APPROVED) {
        summary.paidAmount += payment.amount;
      } else {
        summary.pendingAmount += payment.amount;
      }
    }

    return Array.from(hostMap.values()).map((s) => ({
      ...s,
      totalSessions: s.totalSessions.size,
    }));
  }

  // Get transaction summary for host (grouped by user)
  async getHostTransactionSummary(hostId: string) {
    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        hostId,
        player: {
          registrationStatus: RegistrationStatus.APPROVED,
        },
        session: {
          status: { not: SessionStatus.CANCELLED },
          cancelledAt: null,
        },
      },
      select: {
        amount: true,
        status: true,
        sessionId: true,
        registeredByUserId: true,
        player: {
          select: {
            userId: true,
            user: {
              select: {
                id: true,
                name: true,
                image: true,
              },
            },
          },
        },
      },
    });

    // Group by user
    const userMap = new Map<
      string,
      {
        userId: string;
        userName: string;
        userImage?: string;
        totalSessions: Set<string>;
        totalAmount: number;
        paidAmount: number;
        pendingAmount: number;
      }
    >();

    for (const payment of payments) {
      const userId =
        payment.player.userId || payment.registeredByUserId || 'guest';
      const user = payment.player.user;

      if (!userMap.has(userId)) {
        userMap.set(userId, {
          userId,
          userName: user?.name || 'Guest Player',
          userImage: user?.image || undefined,
          totalSessions: new Set(),
          totalAmount: 0,
          paidAmount: 0,
          pendingAmount: 0,
        });
      }

      const summary = userMap.get(userId)!;
      summary.totalSessions.add(payment.sessionId);
      summary.totalAmount += payment.amount;

      if (payment.status === PaymentStatus.APPROVED) {
        summary.paidAmount += payment.amount;
      } else {
        summary.pendingAmount += payment.amount;
      }
    }

    return Array.from(userMap.values()).map((s) => ({
      ...s,
      totalSessions: s.totalSessions.size,
    }));
  }

  // Get detailed transactions between player and specific host
  async getPlayerTransactionsWithHost(userId: string, hostId: string) {
    const host = await this.prisma.user.findUnique({
      where: { id: hostId },
      select: { id: true, name: true, image: true },
    });

    if (!host) {
      throw new NotFoundException('Host not found');
    }

    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        hostId,
        OR: [{ player: { userId } }, { registeredByUserId: userId }],
        player: {
          registrationStatus: RegistrationStatus.APPROVED,
        },
        session: {
          status: { not: SessionStatus.CANCELLED },
          cancelledAt: null,
        },
      },
      select: {
        id: true,
        sessionId: true,
        amount: true,
        status: true,
        paymentMethod: true,
        submittedAt: true,
        approvedAt: true,
        rejectedAt: true,
        session: {
          select: {
            id: true,
            name: true,
            startTime: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Calculate summary
    const summary = {
      totalAmount: payments.reduce((sum, p) => sum + p.amount, 0),
      paidAmount: payments
        .filter((p) => p.status === PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
      pendingAmount: payments
        .filter((p) => p.status !== PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
    };

    return {
      host,
      payments,
      summary,
    };
  }

  // Get detailed transactions between host and specific user
  async getHostTransactionsWithUser(hostId: string, targetUserId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: { id: true, name: true, image: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        hostId,
        OR: [
          { player: { userId: targetUserId } },
          { registeredByUserId: targetUserId },
        ],
      },
      select: {
        id: true,
        sessionId: true,
        amount: true,
        status: true,
        paymentMethod: true,
        hostNotes: true,
        submittedAt: true,
        approvedAt: true,
        rejectedAt: true,
        session: {
          select: {
            id: true,
            name: true,
            startTime: true,
            status: true,
            cancelledAt: true,
          },
        },
        player: {
          select: {
            id: true,
            name: true,
            registrationStatus: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Filter out payments for rejected/cancelled registrations
    const billablePayments = payments.filter((p) => {
      if (p.session?.status === SessionStatus.CANCELLED) return false;
      if (p.session?.cancelledAt) return false;
      if (
        p.player?.registrationStatus &&
        p.player.registrationStatus !== RegistrationStatus.APPROVED
      ) {
        return false;
      }
      return true;
    });

    // Calculate summary
    const summary = {
      totalAmount: billablePayments.reduce((sum, p) => sum + p.amount, 0),
      paidAmount: billablePayments
        .filter((p) => p.status === PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
      pendingAmount: billablePayments
        .filter((p) => p.status !== PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
    };

    return {
      user,
      payments: billablePayments,
      summary,
    };
  }
}
