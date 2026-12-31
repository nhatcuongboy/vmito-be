import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  SportType,
  VenueCourtStatus,
  VenueRentalAllocationStatus,
} from '@prisma/client';
import { venueSupportsSport } from '../../common/utils/sport.utils';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import {
  CreateCourtBlockDto,
  CreateVenueCourtDto,
  OperatingPeriodDto,
  ReplaceOperatingPeriodsDto,
  UpdateVenueCourtDto,
} from '../dto/venue-court.dto';
import { VenuePricingService } from '../venue-pricing.service';
import { VenueCourtCalendarService } from './venue-court-calendar.service';
import { COURT_SLOT_MINUTES } from '../court-slot.constant';

/** Courts, operating periods and court blocks managed by venue staff. */
@Injectable()
export class VenueCourtSetupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly pricing: VenuePricingService,
    private readonly calendar: VenueCourtCalendarService
  ) {}

  async listCourts(venueId: string) {
    await this.access.ensureVenue(venueId);
    return this.prisma.venueCourt.findMany({
      where: { venueId },
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    });
  }

  async createCourt(
    venueId: string,
    dto: CreateVenueCourtDto,
    userId: string,
    role: string
  ) {
    await this.access.assertOwner(venueId, userId, role);
    await this.assertVenueSport(venueId, dto.sportType);
    const court = await this.prisma.venueCourt.create({
      data: {
        venueId,
        name: dto.name.trim(),
        code: dto.code.trim(),
        status: dto.status,
        displayOrder: dto.displayOrder,
        sportType: dto.sportType,
        notes: dto.notes?.trim() || null,
      },
    });
    await this.syncCapacity(venueId);
    return court;
  }

  async updateCourt(
    venueId: string,
    courtId: string,
    dto: UpdateVenueCourtDto,
    userId: string,
    role: string
  ) {
    await this.access.assertOwner(venueId, userId, role);
    await this.ensureCourt(venueId, courtId);
    await this.assertVenueSport(venueId, dto.sportType);
    const court = await this.prisma.venueCourt.update({
      where: { id: courtId },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.code !== undefined ? { code: dto.code.trim() } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        ...(dto.displayOrder !== undefined
          ? { displayOrder: dto.displayOrder }
          : {}),
        ...(dto.sportType !== undefined ? { sportType: dto.sportType } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes.trim() || null } : {}),
      },
    });
    await this.syncCapacity(venueId);
    return court;
  }

  async removeCourt(
    venueId: string,
    courtId: string,
    userId: string,
    role: string
  ) {
    await this.access.assertOwner(venueId, userId, role);
    await this.ensureCourt(venueId, courtId);
    const futureAllocation =
      await this.prisma.venueRentalCourtAllocation.findFirst({
        where: {
          courtId,
          endTime: { gt: new Date() },
          status: {
            in: [
              VenueRentalAllocationStatus.HELD,
              VenueRentalAllocationStatus.RESERVED,
              VenueRentalAllocationStatus.CONFIRMED,
            ],
          },
        },
        select: { id: true },
      });
    const result = futureAllocation
      ? await this.prisma.venueCourt.update({
          where: { id: courtId },
          data: { status: VenueCourtStatus.INACTIVE },
        })
      : await this.prisma.venueCourt.delete({ where: { id: courtId } });
    await this.syncCapacity(venueId);
    return result;
  }

  private async assertVenueSport(
    venueId: string,
    sport: SportType | null | undefined
  ) {
    if (!sport) return;
    const venue = await this.access.ensureVenue(venueId);
    if (!venueSupportsSport(venue, sport)) {
      throw new BadRequestException(`This venue does not offer ${sport}`);
    }
  }

  async getOperatingPeriods(venueId: string) {
    const venue = await this.access.ensureVenue(venueId);
    const periods = await this.prisma.venueOperatingPeriod.findMany({
      where: { venueId },
      orderBy: [{ dayOfWeek: 'asc' }, { startMinute: 'asc' }],
    });
    return { scheduleNeedsReview: venue.scheduleNeedsReview, periods };
  }

  async replaceOperatingPeriods(
    venueId: string,
    dto: ReplaceOperatingPeriodsDto,
    userId: string,
    role: string
  ) {
    await this.access.assertOwner(venueId, userId, role);
    this.validatePeriods(dto.periods);
    await this.prisma.$transaction(async (tx) => {
      await tx.venueOperatingPeriod.deleteMany({ where: { venueId } });
      await tx.venueOperatingPeriod.createMany({
        data: dto.periods.map((period) => ({ venueId, ...period })),
      });
      if (dto.markReviewed) {
        await tx.venue.update({
          where: { id: venueId },
          data: { scheduleNeedsReview: false },
        });
      }
    });
    return this.getOperatingPeriods(venueId);
  }

  async listBlocks(
    venueId: string,
    userId: string,
    role: string,
    startTime?: Date,
    endTime?: Date
  ) {
    await this.access.assertManager(venueId, userId, role);
    return this.prisma.venueCourtBlock.findMany({
      where: {
        venueId,
        ...(startTime && endTime
          ? { startTime: { lt: endTime }, endTime: { gt: startTime } }
          : {}),
      },
      include: {
        court: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true } },
      },
      orderBy: { startTime: 'asc' },
    });
  }

  async createBlock(
    venueId: string,
    dto: CreateCourtBlockDto,
    userId: string,
    role: string
  ) {
    await this.access.assertManager(venueId, userId, role);
    const venue = await this.access.ensureVenue(venueId);
    const { start, end } = this.pricing.validateTimeRange(
      dto.startTime,
      dto.endTime,
      venue.timezone
    );
    if (dto.courtId) await this.ensureCourt(venueId, dto.courtId);

    return this.prisma.$transaction(async (tx) => {
      await this.calendar.lockVenueDay(tx, venueId, start, venue.timezone);
      const conflicting = await tx.venueRentalCourtAllocation.findFirst({
        where: {
          venueId,
          ...(dto.courtId ? { courtId: dto.courtId } : {}),
          startTime: { lt: end },
          endTime: { gt: start },
          OR: [
            { status: VenueRentalAllocationStatus.CONFIRMED },
            { status: VenueRentalAllocationStatus.RESERVED },
            {
              status: VenueRentalAllocationStatus.HELD,
              expiresAt: { gt: new Date() },
            },
          ],
        },
      });
      if (conflicting) this.calendar.courtUnavailable();
      return tx.venueCourtBlock.create({
        data: {
          venueId,
          courtId: dto.courtId,
          type: dto.type,
          startTime: start,
          endTime: end,
          reason: dto.reason?.trim() || null,
          createdByUserId: userId,
        },
      });
    });
  }

  async removeBlock(
    venueId: string,
    blockId: string,
    userId: string,
    role: string
  ) {
    await this.access.assertManager(venueId, userId, role);
    const block = await this.prisma.venueCourtBlock.findFirst({
      where: { id: blockId, venueId },
    });
    if (!block) throw new NotFoundException('Court block not found');
    return this.prisma.venueCourtBlock.delete({ where: { id: blockId } });
  }

  private validatePeriods(periods: OperatingPeriodDto[]) {
    const byDay = new Map<number, OperatingPeriodDto[]>();
    for (const period of periods) {
      if (
        period.endMinute <= period.startMinute ||
        period.startMinute % COURT_SLOT_MINUTES !== 0 ||
        period.endMinute % COURT_SLOT_MINUTES !== 0
      ) {
        throw new BadRequestException(
          'Operating periods must be valid and align to 30-minute slots'
        );
      }
      const day = byDay.get(period.dayOfWeek) || [];
      day.push(period);
      byDay.set(period.dayOfWeek, day);
    }
    for (const day of byDay.values()) {
      day.sort((a, b) => a.startMinute - b.startMinute);
      if (
        day.some(
          (item, index) =>
            index > 0 && item.startMinute < day[index - 1].endMinute
        )
      ) {
        throw new BadRequestException('Operating periods cannot overlap');
      }
    }
  }

  private async syncCapacity(venueId: string) {
    const numberOfCourts = await this.prisma.venueCourt.count({
      where: { venueId, status: VenueCourtStatus.ACTIVE },
    });
    await this.prisma.venue.update({
      where: { id: venueId },
      data: { numberOfCourts },
    });
  }

  private async ensureCourt(venueId: string, courtId: string) {
    const court = await this.prisma.venueCourt.findFirst({
      where: { id: courtId, venueId },
    });
    if (!court) throw new NotFoundException('Venue court not found');
    return court;
  }
}
