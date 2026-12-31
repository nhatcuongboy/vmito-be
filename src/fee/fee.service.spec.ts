import { FeeType, Gender, PaymentStatus } from '@prisma/client';
import { FeeService } from './fee.service';

type UpdateArgs = {
  where: Record<string, unknown>;
  data: Record<string, unknown>;
};

const member = (id: string, gender: Gender, clubId: string | null = null) => ({
  id,
  gender,
  clubId,
  isClubMember: clubId !== null,
  createdByUserId: null,
});

const ROSTER = [
  ...Array.from({ length: 10 }, (_, i) => member(`m${i}`, Gender.MALE)),
  ...Array.from({ length: 10 }, (_, i) => member(`f${i}`, Gender.FEMALE)),
  ...Array.from({ length: 10 }, (_, i) => member(`c${i}`, Gender.MALE, 'club')),
];

function createService(feeConfig: Record<string, unknown> | null) {
  const tx = {
    sessionFeeConfig: {
      create: jest.fn(({ data }: { data: object }) => Promise.resolve(data)),
    },
    player: {
      findMany: jest.fn().mockResolvedValue(ROSTER),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    paymentRecord: {
      createMany: jest
        .fn<Promise<unknown>, [{ data: { amount: number }[] }]>()
        .mockResolvedValue({}),
      updateMany: jest
        .fn<Promise<{ count: number }>, [UpdateArgs]>()
        .mockResolvedValue({ count: 1 }),
    },
  };
  // Only what runs before the transaction: anything else on the shared client
  // would throw, which is how these tests catch a query that skips `tx`.
  const prisma = {
    session: {
      findUnique: jest.fn().mockResolvedValue({
        id: 's1',
        hostId: 'host',
        startTime: new Date('2026-12-15'),
      }),
    },
    sessionFeeConfig: { findUnique: jest.fn().mockResolvedValue(feeConfig) },
    $transaction: jest.fn((run: (client: typeof tx) => Promise<unknown>) =>
      run(tx)
    ),
  };
  const getPerSessionFee = jest.fn().mockResolvedValue(20_000);
  const service = new FeeService(
    prisma as never,
    { getPerSessionFee } as never,
    { assertAccess: jest.fn() } as never
  );
  return { service, tx, getPerSessionFee };
}

describe('FeeService bulk amounts', () => {
  it('bills a whole roster with one insert and one club lookup', async () => {
    const { service, tx, getPerSessionFee } = createService(null);

    await service.create(
      's1',
      { feeType: FeeType.FIXED, maleFee: 70_000, femaleFee: 60_000 },
      'host'
    );

    expect(getPerSessionFee).toHaveBeenCalledTimes(1);
    expect(getPerSessionFee).toHaveBeenCalledWith(
      'club',
      Gender.MALE,
      expect.any(Date),
      tx
    );
    expect(tx.paymentRecord.createMany).toHaveBeenCalledTimes(1);
    const { data } = tx.paymentRecord.createMany.mock.calls[0][0];
    const count = (amount: number) =>
      data.filter((record) => record.amount === amount).length;
    expect([count(70_000), count(60_000), count(20_000)]).toEqual([10, 10, 10]);
  });

  it('sends approved and submitted payments back to PENDING when the amount moves', async () => {
    const { service, tx } = createService({
      feeType: FeeType.FIXED,
      maleFee: 70_000,
    });

    const result = await service.recalculateAllPayments('s1', 'host');

    // Three groups, two updates each, whatever the roster size.
    expect(tx.paymentRecord.updateMany).toHaveBeenCalledTimes(6);
    expect(result.updated).toBe(6);
    const [[unpaid], [reset]] = tx.paymentRecord.updateMany.mock.calls;
    expect(unpaid.data).toEqual({ amount: 70_000 });
    expect(reset.where.status).toEqual({
      in: [PaymentStatus.SUBMITTED, PaymentStatus.APPROVED],
    });
    expect(reset.data).toMatchObject({
      status: PaymentStatus.PENDING,
      approvedAt: null,
    });
  });

  it('leaves collected and locked payments of a cost split alone', async () => {
    const { service, tx } = createService({
      feeType: FeeType.SPLIT_EVENLY,
      splitMaleAmount: 61_000,
      splitFemaleAmount: 51_000,
    });

    await service.recalculateAllPayments('s1', 'host');

    for (const [{ where }] of tx.paymentRecord.updateMany.mock.calls) {
      expect(where.splitLocked).toBe(false);
      expect((where.status as { in: PaymentStatus[] }).in).not.toContain(
        PaymentStatus.APPROVED
      );
    }
  });
});
