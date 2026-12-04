import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import {
  Prisma,
  VenueRentalDepositMode,
  VenueRentalTransactionPurpose,
  VenueRentalTransactionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import {
  SetRentalRefundAccountDto,
  UpdateRentalPaymentSettingsDto,
} from '../dto/venue-rental-payment.dto';
import { RentalPaymentCoreService } from './rental-payment-core.service';
import {
  PaymentSettings,
  DEFAULT_SETTINGS,
  calculateRentalDeposit,
} from '../rental-payment-policy';

/** Venue payment settings, the public payment policy and per-rental payment snapshots. */
@Injectable()
export class RentalPaymentSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly core: RentalPaymentCoreService
  ) {}

  async getSettings(venueId: string, userId: string, role: string) {
    await this.access.assertManager(venueId, userId, role);
    await this.access.ensureVenue(venueId);
    const settings = await this.prisma.venueRentalPaymentSettings.findUnique({
      where: { venueId },
    });
    return settings || { venueId, ...DEFAULT_SETTINGS };
  }

  /**
   * What a player agrees to before sending a request: deposit and refund
   * terms, without the bank details the manager-only settings carry.
   */
  async getPublicPolicy(venueId: string) {
    await this.access.ensureVenue(venueId);
    const stored = await this.prisma.venueRentalPaymentSettings.findUnique({
      where: { venueId },
    });
    const settings = stored || DEFAULT_SETTINGS;
    return {
      depositMode: settings.depositMode,
      depositValue: settings.depositValue,
      depositDeadlineMinutes: settings.depositDeadlineMinutes,
      balanceDueHours: settings.balanceDueHours,
      refundCutoffHours: settings.refundCutoffHours,
      refundBeforePercent: settings.refundBeforePercent,
      refundAfterPercent: settings.refundAfterPercent,
    };
  }

  /** The player says where a pending refund should go. */
  async setRefundAccount(
    id: string,
    dto: SetRentalRefundAccountDto,
    userId: string
  ) {
    const request = await this.core.getRequest(id);
    if (request.requesterId !== userId) {
      throw new ForbiddenException('Rental requester access required');
    }
    const updated = await this.prisma.venueRentalTransaction.updateMany({
      where: {
        requestId: id,
        purpose: VenueRentalTransactionPurpose.REFUND,
        status: VenueRentalTransactionStatus.PENDING,
      },
      data: {
        refundBankName: dto.bankName.trim(),
        refundAccountNumber: dto.accountNumber.trim(),
        refundAccountName: dto.accountName.trim(),
      },
    });
    if (!updated.count) {
      throw new ConflictException({
        code: 'NO_PENDING_REFUND',
        message: 'There is no pending refund on this rental',
      });
    }
    return { updated: updated.count };
  }

  async updateSettings(
    venueId: string,
    dto: UpdateRentalPaymentSettingsDto,
    userId: string,
    role: string
  ) {
    await this.access.assertOwner(venueId, userId, role);
    await this.access.ensureVenue(venueId);
    const current = await this.prisma.venueRentalPaymentSettings.findUnique({
      where: { venueId },
    });
    const clean = (value: string | undefined) =>
      value === undefined ? undefined : value.trim() || null;
    const merged: PaymentSettings = {
      bankName:
        dto.bankName !== undefined
          ? clean(dto.bankName) || null
          : current?.bankName || null,
      bankAccountNumber:
        dto.bankAccountNumber !== undefined
          ? clean(dto.bankAccountNumber) || null
          : current?.bankAccountNumber || null,
      bankAccountName:
        dto.bankAccountName !== undefined
          ? clean(dto.bankAccountName) || null
          : current?.bankAccountName || null,
      qrUrl:
        dto.qrUrl !== undefined
          ? clean(dto.qrUrl) || null
          : current?.qrUrl || null,
      qrPublicId:
        dto.qrPublicId !== undefined
          ? clean(dto.qrPublicId) || null
          : current?.qrPublicId || null,
      depositMode:
        dto.depositMode ?? current?.depositMode ?? DEFAULT_SETTINGS.depositMode,
      depositValue:
        dto.depositValue ??
        current?.depositValue ??
        DEFAULT_SETTINGS.depositValue,
      depositDeadlineMinutes:
        dto.depositDeadlineMinutes ??
        current?.depositDeadlineMinutes ??
        DEFAULT_SETTINGS.depositDeadlineMinutes,
      balanceDueHours:
        dto.balanceDueHours ??
        current?.balanceDueHours ??
        DEFAULT_SETTINGS.balanceDueHours,
      refundCutoffHours:
        dto.refundCutoffHours ??
        current?.refundCutoffHours ??
        DEFAULT_SETTINGS.refundCutoffHours,
      refundBeforePercent:
        dto.refundBeforePercent ??
        current?.refundBeforePercent ??
        DEFAULT_SETTINGS.refundBeforePercent,
      refundAfterPercent:
        dto.refundAfterPercent ??
        current?.refundAfterPercent ??
        DEFAULT_SETTINGS.refundAfterPercent,
    };
    if (merged.depositMode === VenueRentalDepositMode.NONE) {
      merged.depositValue = 0;
    } else {
      if (
        !merged.bankName ||
        !merged.bankAccountNumber ||
        !merged.bankAccountName
      ) {
        throw new BadRequestException(
          'Bank recipient information is required when deposits are enabled'
        );
      }
      if (
        merged.depositMode === VenueRentalDepositMode.PERCENTAGE &&
        (merged.depositValue < 1 || merged.depositValue > 100)
      ) {
        throw new BadRequestException(
          'Percentage depositValue must be between 1 and 100'
        );
      }
      if (
        merged.depositMode === VenueRentalDepositMode.FIXED &&
        merged.depositValue < 1
      ) {
        throw new BadRequestException('Fixed depositValue must be positive');
      }
    }
    return this.prisma.venueRentalPaymentSettings.upsert({
      where: { venueId },
      create: { venueId, ...merged },
      update: merged,
    });
  }

  async buildSnapshot(
    tx: Prisma.TransactionClient,
    venueId: string,
    totalAmount: number,
    startTime: Date,
    acceptedAt: Date,
    forceNoDeposit = false
  ) {
    const stored = await tx.venueRentalPaymentSettings.findUnique({
      where: { venueId },
    });
    const settings: PaymentSettings = stored || DEFAULT_SETTINGS;
    const depositMode = forceNoDeposit
      ? VenueRentalDepositMode.NONE
      : settings.depositMode;
    const depositValue = forceNoDeposit ? 0 : settings.depositValue;
    const depositAmount = calculateRentalDeposit(
      totalAmount,
      depositMode,
      depositValue
    );
    const balanceDueCandidate = new Date(
      startTime.getTime() - settings.balanceDueHours * 3_600_000
    );
    return {
      paymentDepositMode: depositMode,
      paymentDepositValue: depositValue,
      paymentDepositDeadlineMinutes: settings.depositDeadlineMinutes,
      paymentBalanceDueHours: settings.balanceDueHours,
      paymentRefundCutoffHours: settings.refundCutoffHours,
      paymentRefundBeforePercent: settings.refundBeforePercent,
      paymentRefundAfterPercent: settings.refundAfterPercent,
      paymentBankName: settings.bankName,
      paymentBankAccountNumber: settings.bankAccountNumber,
      paymentBankAccountName: settings.bankAccountName,
      paymentQrUrl: settings.qrUrl,
      paymentQrPublicId: settings.qrPublicId,
      depositAmount,
      balanceAmount: totalAmount - depositAmount,
      depositDueAt: depositAmount
        ? new Date(
            acceptedAt.getTime() + settings.depositDeadlineMinutes * 60_000
          )
        : null,
      balanceDueAt:
        balanceDueCandidate > acceptedAt ? balanceDueCandidate : acceptedAt,
    };
  }
}
