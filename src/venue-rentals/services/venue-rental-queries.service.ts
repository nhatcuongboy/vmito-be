import { Injectable } from '@nestjs/common';
import { ForbiddenException } from '@nestjs/common';
import {
  Prisma,
  Role,
  VenueRentalStatus,
  VenueRentalTransactionPurpose,
  VenueRentalTransactionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import { QueryVenueRentalsDto } from '../dto/venue-rental.dto';
import {
  DEPOSIT_DUE_SOON_MS,
  rentalAttentionReasons,
} from '../rental-attention';
import { VenueRentalCoreService } from './venue-rental-core.service';
import { RENTAL_INCLUDE } from '../venue-rental.constants';

/** Rental listings for players and managers, the attention inbox and customer history. */
@Injectable()
export class VenueRentalQueriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly core: VenueRentalCoreService
  ) {}

  findMine(userId: string, query: QueryVenueRentalsDto) {
    return this.findPage(
      { requesterId: userId, ...this.queryWhere(query) },
      query
    );
  }

  async findManaged(userId: string, role: string, query: QueryVenueRentalsDto) {
    const venueIds =
      role === Role.ADMIN
        ? undefined
        : (
            await this.prisma.venueManager.findMany({
              where: { userId },
              select: { venueId: true },
            })
          ).map((item) => item.venueId);
    if (venueIds && venueIds.length === 0) return this.emptyPage(query);
    if (query.venueId && venueIds && !venueIds.includes(query.venueId)) {
      throw new ForbiddenException('Venue manager access required');
    }
    return this.findPage(
      {
        ...this.queryWhere(query),
        ...(venueIds ? { venueId: query.venueId || { in: venueIds } } : {}),
      },
      query
    );
  }

  /**
   * Rentals waiting on the manager (approval, payment review, refund,
   * deposit about to lapse, overdue balance), each with its reasons — one
   * call for the app's "Cần xử lý" inbox and badges.
   */
  async findAttention(userId: string, role: string, venueId?: string) {
    const venueIds =
      role === Role.ADMIN
        ? undefined
        : (
            await this.prisma.venueManager.findMany({
              where: { userId },
              select: { venueId: true },
            })
          ).map((item) => item.venueId);
    if (venueIds && venueIds.length === 0) return { items: [], count: 0 };
    if (venueId && venueIds && !venueIds.includes(venueId)) {
      throw new ForbiddenException('Venue manager access required');
    }
    const now = new Date();
    const candidates = await this.prisma.venueRentalRequest.findMany({
      where: {
        ...(venueIds ? { venueId: venueId || { in: venueIds } } : {}),
        ...(venueId && !venueIds ? { venueId } : {}),
        OR: [
          { status: VenueRentalStatus.PENDING },
          {
            transactions: {
              some: { status: VenueRentalTransactionStatus.SUBMITTED },
            },
          },
          {
            transactions: {
              some: {
                purpose: VenueRentalTransactionPurpose.REFUND,
                status: VenueRentalTransactionStatus.PENDING,
              },
            },
          },
          {
            status: VenueRentalStatus.AWAITING_DEPOSIT,
            depositDueAt: {
              gt: now,
              lte: new Date(now.getTime() + DEPOSIT_DUE_SOON_MS),
            },
          },
          {
            status: VenueRentalStatus.CONFIRMED,
            balanceAmount: { gt: 0 },
            balanceDueAt: { lt: now },
          },
        ],
      },
      include: {
        ...RENTAL_INCLUDE,
        transactions: {
          select: {
            purpose: true,
            direction: true,
            status: true,
            amount: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    const items = candidates
      .map(({ transactions, ...rental }) => ({
        reasons: rentalAttentionReasons({ ...rental, transactions }, now),
        rental,
      }))
      .filter((item) => item.reasons.length > 0);
    return { items, count: items.length };
  }

  async findOne(id: string, userId: string, role: string) {
    const request = await this.core.getRequest(id);
    if (request.requesterId !== userId && role !== Role.ADMIN) {
      await this.access.assertManager(request.venueId, userId, role);
    }
    return request;
  }

  /** How this customer has behaved at this venue, for the manager's call. */
  async customerHistory(id: string, userId: string, role: string) {
    const source = await this.core.getRequest(id);
    await this.access.assertManager(source.venueId, userId, role);
    const customer = source.requesterId
      ? { requesterId: source.requesterId }
      : { contactPhone: source.contactPhone };
    const where = { venueId: source.venueId, ...customer };
    const [bookings, noShows] = await Promise.all([
      this.prisma.venueRentalRequest.count({
        where: {
          ...where,
          status: {
            in: [VenueRentalStatus.CONFIRMED, VenueRentalStatus.COMPLETED],
          },
        },
      }),
      this.prisma.venueRentalRequest.count({
        where: { ...where, noShowAt: { not: null } },
      }),
    ]);
    return { bookings, noShows };
  }

  private async findPage(
    where: Prisma.VenueRentalRequestWhereInput,
    query: QueryVenueRentalsDto
  ) {
    const skip = (query.page - 1) * query.limit;
    const [data, total] = await Promise.all([
      this.prisma.venueRentalRequest.findMany({
        where,
        include: RENTAL_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip,
        take: query.limit,
      }),
      this.prisma.venueRentalRequest.count({ where }),
    ]);
    return {
      data,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  private emptyPage(query: QueryVenueRentalsDto) {
    return {
      data: [],
      pagination: {
        page: query.page,
        limit: query.limit,
        total: 0,
        totalPages: 0,
      },
    };
  }

  private queryWhere(
    query: QueryVenueRentalsDto
  ): Prisma.VenueRentalRequestWhereInput {
    return {
      ...(query.status ? { status: query.status } : {}),
      ...(query.venueId ? { venueId: query.venueId } : {}),
      ...(query.dateFrom || query.dateTo
        ? {
            OR: [
              {
                quote: {
                  startTime: {
                    ...(query.dateFrom
                      ? { gte: new Date(query.dateFrom) }
                      : {}),
                    ...(query.dateTo ? { lte: new Date(query.dateTo) } : {}),
                  },
                },
              },
              {
                confirmedStartTime: {
                  ...(query.dateFrom ? { gte: new Date(query.dateFrom) } : {}),
                  ...(query.dateTo ? { lte: new Date(query.dateTo) } : {}),
                },
              },
            ],
          }
        : {}),
    };
  }
}
