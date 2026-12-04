import { VenueRentalDepositMode } from '@prisma/client';

/** Venue rental payment settings defaults and the deposit/refund formulas. */
export type PaymentSettings = {
  bankName: string | null;
  bankAccountNumber: string | null;
  bankAccountName: string | null;
  qrUrl: string | null;
  qrPublicId: string | null;
  depositMode: VenueRentalDepositMode;
  depositValue: number;
  depositDeadlineMinutes: number;
  balanceDueHours: number;
  refundCutoffHours: number;
  refundBeforePercent: number;
  refundAfterPercent: number;
};

export const DEFAULT_SETTINGS: PaymentSettings = {
  bankName: null,
  bankAccountNumber: null,
  bankAccountName: null,
  qrUrl: null,
  qrPublicId: null,
  depositMode: VenueRentalDepositMode.NONE,
  depositValue: 0,
  depositDeadlineMinutes: 30,
  balanceDueHours: 2,
  refundCutoffHours: 24,
  refundBeforePercent: 100,
  refundAfterPercent: 0,
};

export function calculateRentalDeposit(
  totalAmount: number,
  mode: VenueRentalDepositMode,
  value: number
) {
  if (mode === VenueRentalDepositMode.NONE) return 0;
  const calculated =
    mode === VenueRentalDepositMode.PERCENTAGE
      ? Math.ceil((totalAmount * value) / 100)
      : value;
  return Math.min(totalAmount, calculated);
}

export function calculateRentalRefund(
  approvedPaid: number,
  isRequesterCancellation: boolean,
  startTime: Date,
  cancelledAt: Date,
  cutoffHours: number,
  beforePercent: number,
  afterPercent: number
) {
  if (!approvedPaid) return 0;
  if (!isRequesterCancellation) return approvedPaid;
  const cutoff = new Date(startTime.getTime() - cutoffHours * 3_600_000);
  const percent = cancelledAt < cutoff ? beforePercent : afterPercent;
  return Math.floor((approvedPaid * percent) / 100);
}
