import {
  VenueRentalDepositMode,
  VenueRentalPaymentMethod,
  VenueRentalStatus,
  VenueRentalTransactionDirection,
  VenueRentalTransactionPurpose,
  VenueRentalTransactionStatus,
} from '@prisma/client';
import { ConflictException } from '@nestjs/common';
import {
  calculateRentalDeposit,
  calculateRentalRefund,
} from './venue-rental-payments.service';
import { buildVenueRentalPaymentsService } from './testing/build-venue-rental-payments-service';

describe('venue rental payment calculations', () => {
  it('rounds percentage deposits up to one VND', () => {
    expect(
      calculateRentalDeposit(101, VenueRentalDepositMode.PERCENTAGE, 10)
    ).toBe(11);
  });

  it('caps fixed deposits at the booking total', () => {
    expect(
      calculateRentalDeposit(100_000, VenueRentalDepositMode.FIXED, 150_000)
    ).toBe(100_000);
  });

  it('does not require a deposit in NONE mode', () => {
    expect(
      calculateRentalDeposit(100_000, VenueRentalDepositMode.NONE, 50)
    ).toBe(0);
  });

  it('refunds venue cancellations in full', () => {
    expect(
      calculateRentalRefund(
        80_000,
        false,
        new Date('2026-08-10T10:00:00Z'),
        new Date('2026-08-10T09:00:00Z'),
        24,
        50,
        0
      )
    ).toBe(80_000);
  });

  it('uses the snapshotted before and after cutoff percentages', () => {
    const start = new Date('2026-08-10T10:00:00Z');
    expect(
      calculateRentalRefund(
        100_000,
        true,
        start,
        new Date('2026-08-09T09:59:59Z'),
        24,
        75,
        10
      )
    ).toBe(75_000);
    expect(
      calculateRentalRefund(
        100_000,
        true,
        start,
        new Date('2026-08-09T10:00:00Z'),
        24,
        75,
        10
      )
    ).toBe(10_000);
  });
});

describe('VenueRentalPaymentsService snapshot', () => {
  it('copies policy and recipient details and makes an immediate overdue balance due now', async () => {
    const settings = {
      bankName: 'VCB',
      bankAccountNumber: '123',
      bankAccountName: 'VENUE',
      qrUrl: 'https://example.com/qr.png',
      qrPublicId: 'qr-1',
      depositMode: VenueRentalDepositMode.PERCENTAGE,
      depositValue: 25,
      depositDeadlineMinutes: 30,
      balanceDueHours: 2,
      refundCutoffHours: 24,
      refundBeforePercent: 80,
      refundAfterPercent: 20,
    };
    const tx = {
      venueRentalPaymentSettings: {
        findUnique: jest.fn().mockResolvedValue(settings),
      },
    };
    const { service } = buildVenueRentalPaymentsService(
      {} as never,
      {} as never,
      {} as never
    );
    const acceptedAt = new Date('2026-08-10T09:00:00Z');
    const snapshot = await service.buildSnapshot(
      tx as never,
      'venue-1',
      100_003,
      new Date('2026-08-10T10:00:00Z'),
      acceptedAt
    );

    expect(snapshot).toMatchObject({
      paymentDepositMode: VenueRentalDepositMode.PERCENTAGE,
      paymentDepositValue: 25,
      paymentBankAccountNumber: '123',
      paymentRefundBeforePercent: 80,
      depositAmount: 25_001,
      balanceAmount: 75_002,
      balanceDueAt: acceptedAt,
    });
    expect(snapshot.depositDueAt).toEqual(new Date('2026-08-10T09:30:00Z'));
  });
});

describe('VenueRentalPaymentsService transaction safety', () => {
  it('lets only one concurrent manager approval process the same payment', async () => {
    const request = {
      id: 'rental-1',
      venueId: 'venue-1',
      requesterId: 'renter-1',
      status: VenueRentalStatus.CONFIRMED,
      depositAmount: 0,
      balanceAmount: 100_000,
      depositDueAt: null,
    };
    const submittedPayment = {
      id: 'payment-1',
      requestId: request.id,
      purpose: VenueRentalTransactionPurpose.BALANCE,
      direction: VenueRentalTransactionDirection.IN,
      method: VenueRentalPaymentMethod.BANK_TRANSFER,
      status: VenueRentalTransactionStatus.SUBMITTED,
      amount: 100_000,
      currency: 'VND',
    };
    let processed = false;
    const tx = {
      $queryRawUnsafe: jest.fn(),
      venueRentalRequest: {
        findUnique: jest.fn().mockResolvedValue(request),
      },
      venueRentalTransaction: {
        findFirst: jest.fn().mockResolvedValue(submittedPayment),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
        updateMany: jest.fn().mockImplementation(() => {
          if (processed) return { count: 0 };
          processed = true;
          return { count: 1 };
        }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          ...submittedPayment,
          status: VenueRentalTransactionStatus.APPROVED,
        }),
      },
      venueRentalEvent: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      venueRentalRequest: { findUnique: jest.fn().mockResolvedValue(request) },
      $transaction: jest.fn((callback: (client: typeof tx) => unknown) =>
        callback(tx)
      ),
    };
    const access = { assertManager: jest.fn().mockResolvedValue(undefined) };
    const notifications = { createForUser: jest.fn().mockResolvedValue({}) };
    const { service } = buildVenueRentalPaymentsService(
      prisma as never,
      access as never,
      notifications as never
    );

    const results = await Promise.allSettled([
      service.approvePayment(
        request.id,
        submittedPayment.id,
        'manager-1',
        'PLAYER'
      ),
      service.approvePayment(
        request.id,
        submittedPayment.id,
        'manager-2',
        'PLAYER'
      ),
    ]);

    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    expect(rejected?.reason).toBeInstanceOf(ConflictException);
    expect((rejected?.reason as ConflictException).getResponse()).toMatchObject(
      {
        code: 'PAYMENT_ALREADY_PROCESSED',
      }
    );
  });

  it('expires an awaiting deposit and releases its Court only once', async () => {
    const expired = {
      id: 'rental-expired',
      venueId: 'venue-1',
      requesterId: 'renter-1',
      status: VenueRentalStatus.AWAITING_DEPOSIT,
      confirmedStartTime: new Date('2026-08-10T10:00:00Z'),
      confirmedCurrency: 'VND',
      paymentRefundCutoffHours: 24,
      paymentRefundBeforePercent: 100,
      paymentRefundAfterPercent: 100,
    };
    const findMany = jest
      .fn()
      .mockResolvedValueOnce([expired])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([expired])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const tx = {
      venueRentalRequest: {
        findUnique: jest.fn().mockResolvedValue(expired),
        updateMany,
      },
      venueRentalCourtAllocation: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      venueRentalTransaction: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      venueRentalEvent: { create: jest.fn().mockResolvedValue({}) },
      $queryRawUnsafe: jest.fn(),
    };
    const prisma = {
      venueRentalRequest: { findMany, updateMany },
      $transaction: jest.fn((callback: (client: typeof tx) => unknown) =>
        callback(tx)
      ),
    };
    const notifications = { createForUser: jest.fn().mockResolvedValue({}) };
    const { service } = buildVenueRentalPaymentsService(
      prisma as never,
      {} as never,
      notifications as never
    );

    await service.processLifecycle();
    await service.processLifecycle();

    expect(tx.venueRentalCourtAllocation.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.venueRentalEvent.create).toHaveBeenCalledTimes(1);
    expect(notifications.createForUser).toHaveBeenCalledTimes(1);
  });

  it('marks an unpaid balance overdue without cancelling the booking', async () => {
    const overdue = {
      id: 'rental-overdue',
      venueId: 'venue-1',
      requesterId: 'renter-1',
      status: VenueRentalStatus.CONFIRMED,
      balanceAmount: 100_000,
      transactions: [{ amount: 20_000 }],
    };
    const prisma = {
      venueRentalRequest: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([overdue]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      venueManager: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const { service } = buildVenueRentalPaymentsService(
      prisma as never,
      {} as never,
      { createForUser: jest.fn().mockResolvedValue({}) } as never
    );

    const result = await service.processLifecycle();

    expect(result.balancesOverdue).toBe(1);
    expect(prisma.venueRentalRequest.updateMany).toHaveBeenCalledTimes(1);
    expect(overdue.status).toBe(VenueRentalStatus.CONFIRMED);
  });
});

describe('VenueRentalPaymentsService proofs waiting for review', () => {
  const hour = 3_600_000;
  const { SUBMITTED, APPROVED, PENDING } = VenueRentalTransactionStatus;
  const { DEPOSIT, BALANCE, REFUND } = VenueRentalTransactionPurpose;

  type Tx = {
    id: string;
    purpose: VenueRentalTransactionPurpose;
    direction: VenueRentalTransactionDirection;
    status: VenueRentalTransactionStatus;
    amount: number;
    submittedAt?: Date;
  };

  const paid = (
    id: string,
    purpose: VenueRentalTransactionPurpose,
    status: VenueRentalTransactionStatus,
    amount: number,
    submittedAt = new Date(Date.now() - hour)
  ): Tx => ({
    id,
    purpose,
    direction: VenueRentalTransactionDirection.IN,
    status,
    amount,
    submittedAt,
  });

  type Args = {
    where: Partial<Tx> & { isAdjustment?: boolean };
    data: Partial<Tx>;
  };

  /** A small in-memory ledger behind the Prisma calls these flows make. */
  function setup(overrides: Record<string, unknown>, ledger: Tx[]) {
    const request = {
      id: 'rental-1',
      venueId: 'venue-1',
      requesterId: 'renter-1',
      status: VenueRentalStatus.CANCELLED as VenueRentalStatus,
      depositAmount: 50_000,
      balanceAmount: 100_000,
      depositDueAt: new Date(Date.now() - hour / 2),
      confirmedStartTime: new Date(Date.now() + 48 * hour),
      confirmedCurrency: 'VND',
      cancelledAt: new Date(),
      cancelledByUserId: null as string | null,
      paymentRefundCutoffHours: 24,
      paymentRefundBeforePercent: 80,
      paymentRefundAfterPercent: 0,
      ...overrides,
    };
    const tx = {
      $queryRawUnsafe: jest.fn(),
      venueRentalRequest: {
        findUnique: jest.fn().mockImplementation(() => ({ ...request })),
        updateMany: jest
          .fn()
          .mockImplementation(({ data }: { data: object }) => {
            Object.assign(request, data);
            return { count: 1 };
          }),
      },
      venueRentalCourtAllocation: { updateMany: jest.fn() },
      venueRentalEvent: { create: jest.fn() },
      venueRentalTransaction: {
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: Args) =>
            ledger.find((item) => item.id === where.id)
          ),
        findUniqueOrThrow: jest
          .fn()
          .mockImplementation(({ where }: Args) =>
            ledger.find((item) => item.id === where.id)
          ),
        findMany: jest
          .fn()
          .mockImplementation(() =>
            ledger.filter((item) => item.purpose === REFUND)
          ),
        aggregate: jest.fn().mockImplementation(({ where }: Args) => ({
          _sum: {
            amount: ledger
              .filter(
                (item) =>
                  !where.isAdjustment &&
                  item.status === APPROVED &&
                  (!where.direction || item.direction === where.direction) &&
                  (!where.purpose || item.purpose === where.purpose)
              )
              .reduce((sum, item) => sum + item.amount, 0),
          },
        })),
        updateMany: jest.fn().mockImplementation(({ where, data }: Args) => {
          Object.assign(ledger.find((item) => item.id === where.id)!, data);
          return { count: 1 };
        }),
        update: jest
          .fn()
          .mockImplementation(({ where, data }: Args) =>
            Object.assign(ledger.find((item) => item.id === where.id)!, data)
          ),
        create: jest
          .fn()
          .mockImplementation(({ data }: { data: Omit<Tx, 'id'> }) => {
            const created: Tx = { id: `refund-${ledger.length}`, ...data };
            ledger.push(created);
            return created;
          }),
      },
    };
    const prisma = {
      venueRentalRequest: { findUnique: jest.fn().mockResolvedValue(request) },
      venueManager: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((callback: (client: typeof tx) => unknown) =>
        callback(tx)
      ),
    };
    const { service } = buildVenueRentalPaymentsService(
      prisma as never,
      { assertManager: jest.fn() } as never,
      { createForUser: jest.fn(), createManyForUsers: jest.fn() } as never
    );
    const approve = (id: string) =>
      service.approvePayment('rental-1', id, 'manager-1', 'PLAYER');
    const refunds = () => ledger.filter((item) => item.purpose === REFUND);
    return { approve, refunds, request };
  }

  it('confirms a deposit sent on time but reviewed after the deadline', async () => {
    const { approve, request } = setup(
      { status: VenueRentalStatus.AWAITING_DEPOSIT },
      [paid('p1', DEPOSIT, SUBMITTED, 50_000)]
    );
    await approve('p1');
    expect(request.status).toBe(VenueRentalStatus.CONFIRMED);
  });

  it('owes the full proof back when the venue cancelled', async () => {
    const { approve, refunds } = setup({ cancelledByUserId: 'manager-1' }, [
      paid('p1', DEPOSIT, SUBMITTED, 50_000),
    ]);
    await approve('p1');
    expect(refunds()).toMatchObject([{ amount: 50_000, status: PENDING }]);
  });

  it('applies the refund policy when the customer cancelled', async () => {
    const { approve, refunds } = setup({ cancelledByUserId: 'renter-1' }, [
      paid('p1', DEPOSIT, SUBMITTED, 50_000),
    ]);
    await approve('p1');
    expect(refunds()).toMatchObject([{ amount: 40_000 }]);
  });

  it('raises a pending refund, and tops up a completed one', async () => {
    const refund = (status: VenueRentalTransactionStatus): Tx => ({
      id: 'r1',
      purpose: REFUND,
      direction: VenueRentalTransactionDirection.OUT,
      status,
      amount: 50_000,
    });
    const pending = setup({}, [
      paid('p1', DEPOSIT, APPROVED, 50_000),
      refund(PENDING),
      paid('p2', BALANCE, SUBMITTED, 100_000),
    ]);
    await pending.approve('p2');
    expect(pending.refunds()).toMatchObject([{ amount: 150_000 }]);

    const completed = setup({}, [
      paid('p1', DEPOSIT, APPROVED, 50_000),
      refund(APPROVED),
      paid('p2', BALANCE, SUBMITTED, 100_000),
    ]);
    await completed.approve('p2');
    expect(completed.refunds()).toMatchObject([
      { amount: 50_000, status: APPROVED },
      { amount: 100_000, status: PENDING },
    ]);
  });

  it('never approves a refund row as if it were a payment', async () => {
    const { approve } = setup({}, [
      {
        id: 'r1',
        purpose: REFUND,
        direction: VenueRentalTransactionDirection.OUT,
        status: PENDING,
        amount: 50_000,
      },
    ]);
    await expect(approve('r1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('leaves an overdue deposit alone while its proof is unreviewed', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const { service } = buildVenueRentalPaymentsService(
      { venueRentalRequest: { findMany } } as never,
      {} as never,
      {} as never
    );
    await service.processLifecycle();
    const noProof = {
      transactions: { none: { purpose: DEPOSIT, status: SUBMITTED } },
    };
    // The expiry sweep and the "5 minutes left" reminder.
    expect(findMany.mock.calls.slice(0, 2)).toMatchObject([
      [{ where: noProof }],
      [{ where: noProof }],
    ]);
  });
});
