import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateFeeConfigDto, UpdateFeeConfigDto } from './dto';
import {
  FeeType,
  Gender,
  PaymentStatus,
  Prisma,
  RegistrationStatus,
} from '@prisma/client';
import { ClubsService } from '../clubs/clubs.service';
import { SessionAccessService } from '../common/session-access/session-access.service';

type FeeAmounts = {
  feeType: FeeType;
  maleFee?: number | null;
  femaleFee?: number | null;
  splitPerPlayer?: number | null;
  splitMaleAmount?: number | null;
  splitFemaleAmount?: number | null;
};

const BILLED_PLAYER_SELECT = {
  id: true,
  gender: true,
  isClubMember: true,
  clubId: true,
  createdByUserId: true,
} satisfies Prisma.PlayerSelect;

type BilledPlayer = Prisma.PlayerGetPayload<{
  select: typeof BILLED_PLAYER_SELECT;
}>;

/** Players who owe the same amount for the same reason. */
interface FeeGroup {
  amount: number;
  clubFeeApplied: boolean;
  players: BilledPlayer[];
}

@Injectable()
export class FeeService {
  private readonly feeConfigSelect = {
    id: true,
    sessionId: true,
    feeType: true,
    maleFee: true,
    femaleFee: true,
    splitTotal: true,
    splitPerPlayer: true,
    splitMaleAmount: true,
    splitFemaleAmount: true,
    notes: true,
    createdAt: true,
    updatedAt: true,
  };

  constructor(
    private prisma: PrismaService,
    private clubsService: ClubsService,
    private access: SessionAccessService
  ) {}

  async findBySessionId(sessionId: string) {
    return this.prisma.sessionFeeConfig.findUnique({
      where: { sessionId },
      select: this.feeConfigSelect,
    });
  }

  async create(
    sessionId: string,
    dto: CreateFeeConfigDto,
    userId: string,
    role?: string
  ) {
    // Verify session exists and user is the host
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { id: true, hostId: true, status: true, startTime: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.access.assertAccess(
      session,
      userId,
      role,
      'SESSION',
      'fee.create'
    );

    // Check if fee config already exists
    const existing = await this.prisma.sessionFeeConfig.findUnique({
      where: { sessionId },
    });

    if (existing) {
      throw new ConflictException('Fee config already exists for this session');
    }

    // Validate DTO based on fee type
    if (dto.feeType === FeeType.FIXED) {
      if (!dto.maleFee && !dto.femaleFee) {
        throw new BadRequestException(
          'At least one of maleFee or femaleFee is required for FIXED fee type'
        );
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const feeConfig = await tx.sessionFeeConfig.create({
        data: {
          sessionId,
          feeType: dto.feeType,
          maleFee: dto.maleFee,
          femaleFee: dto.femaleFee,
          notes: dto.notes,
        },
        select: this.feeConfigSelect,
      });

      // Create payment records for existing players if FIXED fee type
      if (dto.feeType === FeeType.FIXED) {
        await this.createPaymentRecordsForSession(tx, feeConfig, session);
      }

      return feeConfig;
    });
  }

  async update(
    sessionId: string,
    dto: UpdateFeeConfigDto,
    userId: string,
    role?: string
  ) {
    // Verify session exists and user is the host
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { id: true, hostId: true, status: true, startTime: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.access.assertAccess(
      session,
      userId,
      role,
      'SESSION',
      'fee.update'
    );

    // Check if fee config exists
    const existing = await this.prisma.sessionFeeConfig.findUnique({
      where: { sessionId },
    });

    if (!existing) {
      throw new NotFoundException('Fee config not found');
    }

    const newFeeType = dto.feeType || existing.feeType;

    return this.prisma.$transaction(async (tx) => {
      const feeConfig = await tx.sessionFeeConfig.update({
        where: { sessionId },
        data: {
          feeType: dto.feeType,
          maleFee: dto.maleFee,
          femaleFee: dto.femaleFee,
          splitTotal: dto.splitTotal,
          notes: dto.notes,
          // Calculate split per player if setting split total
          splitPerPlayer: dto.splitTotal
            ? await this.calculateSplitPerPlayer(tx, sessionId, dto.splitTotal)
            : undefined,
          // These only describe the calculator's result; a new total or a
          // switch to FIXED makes them stale.
          ...((dto.splitTotal || newFeeType === FeeType.FIXED) && {
            splitMaleAmount: null,
            splitFemaleAmount: null,
          }),
        },
        select: this.feeConfigSelect,
      });

      // Update payment records if fee amounts changed
      if (newFeeType === FeeType.FIXED) {
        await tx.paymentRecord.updateMany({
          where: { sessionId, splitLocked: true },
          data: { splitLocked: false },
        });
        await this.syncPaymentAmounts(tx, feeConfig, session);
      } else if (dto.splitTotal && feeConfig.splitPerPlayer) {
        await this.updateSplitPaymentAmounts(
          tx,
          sessionId,
          feeConfig.splitPerPlayer
        );
      }

      return feeConfig;
    });
  }

  async delete(sessionId: string, userId: string, role?: string) {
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
      'fee.delete'
    );

    // Check if fee config exists
    const existing = await this.prisma.sessionFeeConfig.findUnique({
      where: { sessionId },
    });

    if (!existing) {
      throw new NotFoundException('Fee config not found');
    }

    await this.prisma.$transaction([
      this.prisma.sessionFeeConfig.delete({ where: { sessionId } }),
      this.prisma.paymentRecord.deleteMany({ where: { sessionId } }),
    ]);

    return { message: 'Fee config deleted successfully' };
  }

  // Public helper: Create payment record for a single player
  async createPaymentRecordForPlayer(
    sessionId: string,
    playerId: string,
    hostId: string
  ): Promise<void> {
    // Check if session has fee config
    const feeConfig = await this.prisma.sessionFeeConfig.findUnique({
      where: { sessionId },
      select: {
        feeType: true,
        maleFee: true,
        femaleFee: true,
        splitPerPlayer: true,
        splitMaleAmount: true,
        splitFemaleAmount: true,
      },
    });

    // No fee config, no payment record needed
    if (!feeConfig) return;

    // Get session for date lookup
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { startTime: true },
    });

    if (!session) return;

    // Get player info including fixed member status
    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      select: {
        id: true,
        gender: true,
        userId: true,
        createdByUserId: true,
        isClubMember: true,
        clubId: true,
        registrationStatus: true,
      },
    });

    if (!player) return;

    // Pending join requests are billed only once the host approves them
    // (approval calls this method again).
    if (player.registrationStatus !== RegistrationStatus.APPROVED) return;

    const { amount, clubFeeApplied } =
      await this.calculatePaymentAmountForPlayer(feeConfig, player, session);
    await this.syncPlayerClubFeeApplied(player.id, clubFeeApplied);

    // Check if payment record already exists
    const existing = await this.prisma.paymentRecord.findUnique({
      where: { playerId: player.id },
    });

    // Create or update payment record
    if (!existing) {
      await this.prisma.paymentRecord.create({
        data: {
          sessionId,
          playerId: player.id,
          hostId,
          registeredByUserId: player.createdByUserId,
          amount,
          status: PaymentStatus.PENDING,
        },
      });
    } else if (
      existing.amount !== amount &&
      !this.isFrozenBySplit(feeConfig, existing)
    ) {
      // Update amount if it has changed (e.g., player became a fixed member).
      // Reset approval status since the previously approved amount is no longer valid.
      const shouldResetStatus =
        existing.status === PaymentStatus.APPROVED ||
        existing.status === PaymentStatus.SUBMITTED;

      await this.prisma.paymentRecord.update({
        where: { id: existing.id },
        data: {
          amount,
          ...(shouldResetStatus && {
            status: PaymentStatus.PENDING,
            submittedAt: null,
            approvedAt: null,
            rejectedAt: null,
          }),
        },
      });
    }
  }

  /**
   * Recalculate and update the payment record for a single player
   */
  async recalculatePlayerPayment(
    sessionId: string,
    playerId: string
  ): Promise<void> {
    const feeConfig = await this.prisma.sessionFeeConfig.findUnique({
      where: { sessionId },
    });

    if (!feeConfig) return;

    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { startTime: true },
    });

    if (!session) return;

    const player = await this.prisma.player.findUnique({
      where: { id: playerId },
      select: {
        id: true,
        gender: true,
        userId: true,
        isClubMember: true,
        clubId: true,
      },
    });

    if (!player) return;

    const { amount: newAmount, clubFeeApplied } =
      await this.calculatePaymentAmountForPlayer(feeConfig, player, session);
    await this.syncPlayerClubFeeApplied(player.id, clubFeeApplied);

    const payment = await this.prisma.paymentRecord.findUnique({
      where: { playerId: player.id },
    });

    if (
      payment &&
      payment.amount !== newAmount &&
      !this.isFrozenBySplit(feeConfig, payment)
    ) {
      // When the fee amount changes, the previous approval/submission is no longer
      // valid for the new amount. Reset back to PENDING so the host must re-approve.
      const shouldResetStatus =
        payment.status === PaymentStatus.APPROVED ||
        payment.status === PaymentStatus.SUBMITTED;

      await this.prisma.paymentRecord.update({
        where: { id: payment.id },
        data: {
          amount: newAmount,
          ...(shouldResetStatus && {
            status: PaymentStatus.PENDING,
            submittedAt: null,
            approvedAt: null,
            rejectedAt: null,
          }),
        },
      });
    }
  }

  /**
   * Recalculate all payment records for a session based on latest fee config
   * This will apply the latest club fee config for monthly members
   */
  async recalculateAllPayments(
    sessionId: string,
    userId: string,
    role?: string
  ): Promise<{ updated: number; message: string }> {
    // Verify session exists and user is the host
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { id: true, hostId: true, status: true, startTime: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.access.assertAccess(
      session,
      userId,
      role,
      'SESSION',
      'fee.recalculate'
    );

    // Check if fee config exists
    const feeConfig = await this.prisma.sessionFeeConfig.findUnique({
      where: { sessionId },
    });

    if (!feeConfig) {
      throw new NotFoundException('Fee config not found for this session');
    }

    const updatedCount = await this.prisma.$transaction((tx) =>
      this.syncPaymentAmounts(tx, feeConfig, session)
    );

    return {
      updated: updatedCount,
      message: `Successfully recalculated ${updatedCount} payment(s)`,
    };
  }

  // Helper: Calculate fee for a player based on gender
  calculatePlayerFee(feeConfig: FeeAmounts, gender: Gender): number {
    if (feeConfig.feeType === FeeType.SPLIT_EVENLY) {
      const splitAmount =
        gender === Gender.FEMALE
          ? feeConfig.splitFemaleAmount
          : feeConfig.splitMaleAmount;
      return splitAmount ?? feeConfig.splitPerPlayer ?? 0;
    }

    if (gender === Gender.FEMALE) {
      return feeConfig.femaleFee || feeConfig.maleFee || 0;
    }

    return feeConfig.maleFee || feeConfig.femaleFee || 0;
  }

  // Money already collected under a cost split stays as it was billed, and
  // players the host left out stay at zero, whatever edits follow.
  private isFrozenBySplit(
    feeConfig: { feeType: FeeType; splitMaleAmount?: number | null },
    payment: { splitLocked: boolean; status: PaymentStatus }
  ): boolean {
    if (feeConfig.feeType !== FeeType.SPLIT_EVENLY) return false;
    return (
      payment.splitLocked ||
      (feeConfig.splitMaleAmount != null &&
        payment.status === PaymentStatus.APPROVED)
    );
  }

  private async calculatePaymentAmountForPlayer(
    feeConfig: FeeAmounts,
    player: {
      id: string;
      gender?: Gender | null;
      isClubMember?: boolean;
      clubId?: string | null;
    },
    session: { startTime?: Date | null },
    tx?: Prisma.TransactionClient
  ): Promise<{ amount: number; clubFeeApplied: boolean }> {
    const gender = player.gender || Gender.MALE;
    const fallbackAmount = this.calculatePlayerFee(feeConfig, gender);

    // Priority 1: Club fixed fee — applies to any player assigned to a club
    // that has a per-session fee configured for the session's month.
    if (player.isClubMember && player.clubId && session.startTime) {
      const fixedMemberFee = await this.clubsService.getPerSessionFee(
        player.clubId,
        gender,
        session.startTime,
        tx
      );

      if (fixedMemberFee !== null) {
        return {
          amount: fixedMemberFee,
          clubFeeApplied: true,
        };
      }
    }

    // Priority 2: Session default fee
    return { amount: fallbackAmount, clubFeeApplied: false };
  }

  private async syncPlayerClubFeeApplied(
    playerId: string,
    clubFeeApplied: boolean
  ) {
    await this.prisma.player.update({
      where: { id: playerId },
      data: { clubFeeApplied },
    });
  }

  /**
   * Amounts for a whole roster. An amount depends only on gender and club, so
   * the club fee is looked up once per group instead of once per player.
   *
   * Everything here and in the callers runs on `tx`: a query on the shared
   * client inside a transaction needs a second connection and can starve the
   * pool.
   */
  private async groupPlayersByFee(
    tx: Prisma.TransactionClient,
    feeConfig: FeeAmounts,
    players: BilledPlayer[],
    session: { startTime: Date | null }
  ): Promise<FeeGroup[]> {
    const rosters = new Map<string, BilledPlayer[]>();
    for (const player of players) {
      const key = `${player.gender}:${player.isClubMember ? player.clubId : ''}`;
      rosters.set(key, [...(rosters.get(key) ?? []), player]);
    }

    const groups: FeeGroup[] = [];
    for (const roster of rosters.values()) {
      const fee = await this.calculatePaymentAmountForPlayer(
        feeConfig,
        roster[0],
        session,
        tx
      );
      groups.push({ ...fee, players: roster });
    }
    return groups;
  }

  private async syncClubFeeApplied(
    tx: Prisma.TransactionClient,
    { players, clubFeeApplied }: FeeGroup
  ) {
    await tx.player.updateMany({
      where: {
        id: { in: players.map((player) => player.id) },
        clubFeeApplied: !clubFeeApplied,
      },
      data: { clubFeeApplied },
    });
  }

  // Helper: Create payment records for all players in session
  private async createPaymentRecordsForSession(
    tx: Prisma.TransactionClient,
    feeConfig: FeeAmounts,
    session: { id: string; hostId: string; startTime: Date | null }
  ) {
    const players = await tx.player.findMany({
      where: {
        sessionId: session.id,
        // Only approved players are billed — pending/rejected must not be.
        registrationStatus: RegistrationStatus.APPROVED,
      },
      select: BILLED_PLAYER_SELECT,
    });

    const groups = await this.groupPlayersByFee(
      tx,
      feeConfig,
      players,
      session
    );
    for (const group of groups) await this.syncClubFeeApplied(tx, group);

    await tx.paymentRecord.createMany({
      data: groups.flatMap(({ amount, players }) =>
        players.map((player) => ({
          sessionId: session.id,
          playerId: player.id,
          hostId: session.hostId,
          registeredByUserId: player.createdByUserId,
          amount,
          status: PaymentStatus.PENDING,
        }))
      ),
      // A player who already has a record keeps it.
      skipDuplicates: true,
    });
  }

  /**
   * Brings every payment record of the session to its current amount and
   * returns how many changed. Records frozen by a cost split are left alone
   * (see {@link isFrozenBySplit}).
   */
  private async syncPaymentAmounts(
    tx: Prisma.TransactionClient,
    feeConfig: FeeAmounts,
    session: { id: string; startTime: Date | null }
  ): Promise<number> {
    const isSplit = feeConfig.feeType === FeeType.SPLIT_EVENLY;
    const isApprovedFrozen = isSplit && feeConfig.splitMaleAmount != null;

    const players = await tx.player.findMany({
      where: { paymentRecord: { is: { sessionId: session.id } } },
      select: BILLED_PLAYER_SELECT,
    });

    let updatedCount = 0;
    for (const group of await this.groupPlayersByFee(
      tx,
      feeConfig,
      players,
      session
    )) {
      await this.syncClubFeeApplied(tx, group);

      const { amount } = group;
      const outdated = {
        playerId: { in: group.players.map((player) => player.id) },
        amount: { not: amount },
        ...(isSplit && { splitLocked: false }),
      };
      // Unpaid records first: the update locks them, so one approved meanwhile
      // is approved at the new amount.
      const unpaid = await tx.paymentRecord.updateMany({
        where: {
          ...outdated,
          status: { in: [PaymentStatus.PENDING, PaymentStatus.REJECTED] },
        },
        data: { amount },
      });
      // An approval or a proof sent for the old amount is no longer valid.
      const reset = await tx.paymentRecord.updateMany({
        where: {
          ...outdated,
          status: {
            in: isApprovedFrozen
              ? [PaymentStatus.SUBMITTED]
              : [PaymentStatus.SUBMITTED, PaymentStatus.APPROVED],
          },
        },
        data: {
          amount,
          status: PaymentStatus.PENDING,
          submittedAt: null,
          approvedAt: null,
          rejectedAt: null,
        },
      });
      updatedCount += unpaid.count + reset.count;
    }
    return updatedCount;
  }

  // Helper: Calculate split per player
  private async calculateSplitPerPlayer(
    tx: Prisma.TransactionClient,
    sessionId: string,
    splitTotal: number
  ): Promise<number> {
    const playerCount = await tx.player.count({
      where: {
        sessionId,
        registrationStatus: RegistrationStatus.APPROVED,
      },
    });

    if (playerCount === 0) return 0;

    return Math.ceil(splitTotal / playerCount);
  }

  // Helper: Update split payment amounts
  private async updateSplitPaymentAmounts(
    tx: Prisma.TransactionClient,
    sessionId: string,
    splitPerPlayer: number
  ) {
    await tx.paymentRecord.updateMany({
      where: {
        sessionId,
        splitLocked: false,
        status: { not: PaymentStatus.APPROVED },
        player: {
          registrationStatus: RegistrationStatus.APPROVED,
          clubFeeApplied: false,
        },
      },
      data: { amount: splitPerPlayer },
    });
  }
}
