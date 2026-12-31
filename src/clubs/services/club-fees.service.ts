import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateClubFeeDto, UpsertClubMonthlyMemberDto } from '../dto';
import { Prisma, Gender, MemberStatus, ClubStatus, Role } from '@prisma/client';
import { ClubAccessService } from './club-access.service';

/** Club fees, monthly members and attendance. */
@Injectable()
export class ClubFeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubAccess: ClubAccessService
  ) {}

  private validateMonthYear(year: number, month: number) {
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new BadRequestException('month must be between 1 and 12');
    }

    if (!Number.isInteger(year) || year < 2020 || year > 2100) {
      throw new BadRequestException('year must be between 2020 and 2100');
    }
  }

  async getClubFees(clubId: string, hostId: string, userRole?: Role) {
    await this.clubAccess.ensureManagedClub(clubId, hostId, userRole);

    return this.prisma.clubFeeConfig.findMany({
      where: { clubId },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });
  }

  async getClubCurrentFees(clubId: string, userId?: string) {
    const club = await this.prisma.club.findUnique({
      where: { id: clubId },
      select: { status: true, isPublic: true },
    });

    if (!club || club.status === ClubStatus.PENDING || !club.isPublic) {
      throw new NotFoundException('Club not found');
    }

    // Same month derivation as getPerSessionFee, so the card shows the fee
    // that would actually be charged.
    const now = new Date();
    const month = now.getMonth() + 1;
    const year = now.getFullYear();
    const nextMonth = month === 12 ? 1 : month + 1;
    const nextYear = month === 12 ? year + 1 : year;

    const select = {
      month: true,
      year: true,
      maleFeeMonthly: true,
      femaleFeeMonthly: true,
      maleFeePerSession: true,
      femaleFeePerSession: true,
      notes: true,
    } as const;

    const [current, next, monthlyMember] = await Promise.all([
      this.prisma.clubFeeConfig.findUnique({
        where: { clubId_month_year: { clubId, month, year } },
        select,
      }),
      this.prisma.clubFeeConfig.findUnique({
        where: {
          clubId_month_year: { clubId, month: nextMonth, year: nextYear },
        },
        select,
      }),
      userId
        ? this.prisma.clubMonthlyMember.findUnique({
            where: {
              clubId_userId_month_year: { clubId, userId, month, year },
            },
            select: { id: true },
          })
        : null,
    ]);

    return {
      current,
      next,
      isMonthlyMember: monthlyMember !== null,
    };
  }

  async getClubFeeForMonth(
    clubId: string,
    hostId: string,
    year: number,
    month: number,
    userRole?: Role
  ) {
    await this.clubAccess.ensureManagedClub(clubId, hostId, userRole);
    this.validateMonthYear(year, month);

    return this.prisma.clubFeeConfig.findUnique({
      where: {
        clubId_month_year: { clubId, month, year },
      },
    });
  }

  async upsertClubFee(
    clubId: string,
    hostId: string,
    dto: CreateClubFeeDto,
    userRole?: Role
  ) {
    await this.clubAccess.ensureManagedClub(clubId, hostId, userRole);
    this.validateMonthYear(dto.year, dto.month);

    if (!dto.maleFeePerSession && !dto.femaleFeePerSession) {
      throw new BadRequestException(
        'At least one per-session fee must be provided'
      );
    }

    return this.prisma.clubFeeConfig.upsert({
      where: {
        clubId_month_year: {
          clubId,
          month: dto.month,
          year: dto.year,
        },
      },
      create: {
        clubId,
        ...dto,
      },
      update: {
        maleFeeMonthly: dto.maleFeeMonthly,
        femaleFeeMonthly: dto.femaleFeeMonthly,
        maleFeePerSession: dto.maleFeePerSession,
        femaleFeePerSession: dto.femaleFeePerSession,
        notes: dto.notes,
      },
    });
  }

  async deleteClubFee(feeId: string, hostId: string, userRole?: Role) {
    const fee = await this.prisma.clubFeeConfig.findFirst({
      where: {
        id: feeId,
        ...(userRole === Role.ADMIN ? {} : { club: { hostId } }),
      },
    });

    if (!fee) {
      throw new NotFoundException('Fee configuration not found');
    }

    await this.prisma.clubFeeConfig.delete({
      where: { id: feeId },
    });

    return { success: true };
  }

  async getClubMonthlyMembers(
    clubId: string,
    hostId: string,
    year: number,
    month: number,
    userRole?: Role
  ) {
    await this.clubAccess.ensureManagedClub(clubId, hostId, userRole);
    this.validateMonthYear(year, month);

    return this.prisma.clubMonthlyMember.findMany({
      where: { clubId, year, month },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            gender: true,
            image: true,
            phone: true,
            level: true,
          },
        },
      },
      orderBy: [{ createdAt: 'asc' }],
    });
  }

  async upsertClubMonthlyMember(
    clubId: string,
    hostId: string,
    dto: UpsertClubMonthlyMemberDto,
    userRole?: Role
  ) {
    await this.clubAccess.ensureManagedClub(clubId, hostId, userRole);
    this.validateMonthYear(dto.year, dto.month);

    const membership = await this.prisma.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId: dto.userId } },
      select: { status: true },
    });

    if (membership?.status !== MemberStatus.ACTIVE) {
      throw new BadRequestException(
        'User must be an active club member before being assigned as a monthly member'
      );
    }

    return this.prisma.clubMonthlyMember.upsert({
      where: {
        clubId_userId_month_year: {
          clubId,
          userId: dto.userId,
          month: dto.month,
          year: dto.year,
        },
      },
      create: {
        clubId,
        userId: dto.userId,
        month: dto.month,
        year: dto.year,
      },
      update: {},
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            gender: true,
            image: true,
            phone: true,
            level: true,
          },
        },
      },
    });
  }

  async deleteClubMonthlyMember(
    clubId: string,
    hostId: string,
    userId: string,
    year: number,
    month: number,
    userRole?: Role
  ) {
    await this.clubAccess.ensureManagedClub(clubId, hostId, userRole);
    this.validateMonthYear(year, month);

    await this.prisma.clubMonthlyMember.deleteMany({
      where: { clubId, userId, year, month },
    });

    return { success: true };
  }

  // ===========================================
  // Announcements
  // ===========================================

  async isMonthlyMember(
    clubId: string,
    userId: string,
    sessionDate: Date
  ): Promise<boolean> {
    const month = sessionDate.getMonth() + 1;
    const year = sessionDate.getFullYear();

    const monthlyMember = await this.prisma.clubMonthlyMember.findUnique({
      where: {
        clubId_userId_month_year: { clubId, userId, month, year },
      },
      select: { id: true },
    });

    return Boolean(monthlyMember);
  }

  async getPerSessionFee(
    clubId: string,
    gender: Gender,
    sessionDate: Date,
    tx?: Prisma.TransactionClient
  ): Promise<number | null> {
    const month = sessionDate.getMonth() + 1;
    const year = sessionDate.getFullYear();

    const feeConfig = await (tx || this.prisma).clubFeeConfig.findUnique({
      where: {
        clubId_month_year: { clubId, month, year },
      },
    });

    if (!feeConfig) {
      return null;
    }

    if (gender === Gender.FEMALE) {
      return (
        feeConfig.femaleFeePerSession ?? feeConfig.maleFeePerSession ?? null
      );
    }

    return feeConfig.maleFeePerSession ?? feeConfig.femaleFeePerSession ?? null;
  }

  async recordAttendance(
    sessionId: string,
    playerData: Array<{ userId?: string; clubId?: string }>,
    tx?: Prisma.TransactionClient
  ) {
    const prismaClient = tx || this.prisma;

    const clubPlayersMap = new Map<string, string[]>();
    for (const player of playerData) {
      if (player.userId && player.clubId) {
        const users = clubPlayersMap.get(player.clubId) || [];
        users.push(player.userId);
        clubPlayersMap.set(player.clubId, users);
      }
    }

    const now = new Date();

    for (const [clubId, userIds] of clubPlayersMap.entries()) {
      await prismaClient.clubSession.upsert({
        where: {
          clubId_sessionId: { clubId, sessionId },
        },
        create: {
          clubId,
          sessionId,
          attendanceCount: userIds.length,
        },
        update: {
          attendanceCount: userIds.length,
        },
      });

      for (const userId of userIds) {
        await prismaClient.clubMember.updateMany({
          where: { clubId, userId },
          data: {
            attendanceCount: { increment: 1 },
            lastAttendedAt: now,
          },
        });
      }

      await prismaClient.club.update({
        where: { id: clubId },
        data: {
          sessionCount: { increment: 1 },
          totalPlayersServed: { increment: userIds.length },
        },
      });
    }
  }
  // ===========================================
  // Admin Management Endpoints
  // ===========================================
}
