import { Injectable } from '@nestjs/common';
import {
  PaymentStatus,
  Prisma,
  RegistrationStatus,
  SessionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MySpendingReportQueryDto } from './dto';
import {
  bucketKey,
  resolveHostReportRange,
  resolvePreviousRange,
  ResolvedHostReportRange,
} from './host-report.util';

const SPENDING_SELECT = {
  amount: true,
  status: true,
  session: {
    select: {
      id: true,
      name: true,
      slug: true,
      startTime: true,
      createdAt: true,
      host: { select: { id: true, name: true, image: true } },
    },
  },
} satisfies Prisma.PaymentRecordSelect;

type SpendingRecord = Prisma.PaymentRecordGetPayload<{
  select: typeof SPENDING_SELECT;
}>;

/** `submitted` = proof sent, waiting for the host. `unpaid` = PENDING or REJECTED. */
export interface SpendingAmounts {
  total: number;
  paid: number;
  submitted: number;
  unpaid: number;
}

export interface SpendingSessionRow extends SpendingAmounts {
  sessionId: string;
  name: string;
  slug: string | null;
  startTime: string;
  host: { id: string; name: string; image: string | null };
  /** Slots this user pays for: their own plus account-less guests. */
  slotCount: number;
}

const UNPAID_STATUSES = [PaymentStatus.PENDING, PaymentStatus.REJECTED];
const MINUTE_MS = 60 * 1000;

const emptyAmounts = (): SpendingAmounts => ({
  total: 0,
  paid: 0,
  submitted: 0,
  unpaid: 0,
});

const addRecord = (
  amounts: SpendingAmounts,
  record: Pick<SpendingRecord, 'amount' | 'status'>
) => {
  amounts.total += record.amount;
  if (record.status === PaymentStatus.APPROVED) {
    amounts.paid += record.amount;
  } else if (record.status === PaymentStatus.SUBMITTED) {
    amounts.submitted += record.amount;
  } else {
    amounts.unpaid += record.amount;
  }
};

/** Same rule as the host report: played date, or creation date when unscheduled. */
const sessionDate = (session: SpendingRecord['session']) =>
  session.startTime ?? session.createdAt;

@Injectable()
export class MySpendingReportService {
  constructor(private readonly prisma: PrismaService) {}

  async getReport(userId: string, query: MySpendingReportQueryDto) {
    const range = resolveHostReportRange(query);
    const previousRange = resolvePreviousRange(range);

    const [records, previousRecords, earlierUnpaid] = await Promise.all([
      this.loadRecords(userId, range.from, range.to),
      this.loadRecords(userId, previousRange.from, previousRange.to),
      this.loadEarlierUnpaid(userId, range.from),
    ]);
    const sessions = this.buildSessions(records);

    return {
      range: {
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        granularity: range.granularity,
      },
      totals: { ...this.sum(records), sessionCount: sessions.length },
      previous: {
        from: previousRange.from.toISOString(),
        to: previousRange.to.toISOString(),
        ...this.sum(previousRecords),
      },
      earlierUnpaid,
      series: this.buildSeries(records, range, query.utcOffsetMinutes ?? 0),
      sessions,
    };
  }

  /**
   * Fees this user is the one to pay: their own slot, plus guests they
   * registered who have no account. A guest with an account pays for
   * themselves. Sessions the user hosts are left out entirely: the slots a
   * host registers carry `registeredByUserId = host`, but that money is the
   * host's income, not their spending.
   *
   * Removing a session's fee keeps its payment records. The unpaid ones are no
   * longer owed; money already paid or sent still counts.
   */
  private payableBy(userId: string): Prisma.PaymentRecordWhereInput {
    return {
      OR: [
        { player: { userId } },
        { registeredByUserId: userId, player: { userId: null } },
      ],
      amount: { gt: 0 },
      player: { registrationStatus: RegistrationStatus.APPROVED },
      NOT: { status: { in: UNPAID_STATUSES }, session: { feeConfig: null } },
    };
  }

  private payableSession(
    userId: string,
    date: Prisma.DateTimeFilter
  ): Prisma.SessionWhereInput {
    return {
      hostId: { not: userId },
      status: { not: SessionStatus.CANCELLED },
      cancelledAt: null,
      OR: [{ startTime: date }, { startTime: null, createdAt: date }],
    };
  }

  private loadRecords(
    userId: string,
    from: Date,
    to: Date
  ): Promise<SpendingRecord[]> {
    return this.prisma.paymentRecord.findMany({
      where: {
        ...this.payableBy(userId),
        session: this.payableSession(userId, { gte: from, lte: to }),
      },
      select: SPENDING_SELECT,
    });
  }

  /** Debts older than the range, so they don't vanish when a new month starts. */
  private async loadEarlierUnpaid(userId: string, before: Date) {
    const records = await this.prisma.paymentRecord.findMany({
      where: {
        ...this.payableBy(userId),
        status: { in: UNPAID_STATUSES },
        session: this.payableSession(userId, { lt: before }),
      },
      select: {
        amount: true,
        session: { select: { id: true, startTime: true, createdAt: true } },
      },
    });

    let oldest: Date | null = null;
    for (const { session } of records) {
      const date = session.startTime ?? session.createdAt;
      if (!oldest || date < oldest) oldest = date;
    }

    return {
      amount: records.reduce((sum, record) => sum + record.amount, 0),
      sessionCount: new Set(records.map((record) => record.session.id)).size,
      oldestAt: oldest?.toISOString() ?? null,
    };
  }

  private sum(records: SpendingRecord[]): SpendingAmounts {
    const totals = emptyAmounts();
    for (const record of records) addRecord(totals, record);
    return totals;
  }

  private buildSeries(
    records: SpendingRecord[],
    range: ResolvedHostReportRange,
    utcOffsetMinutes: number
  ) {
    const buckets = new Map<string, SpendingAmounts>();
    for (const record of records) {
      // `bucketKey` reads UTC parts; shifting first makes them the caller's.
      const local = new Date(
        sessionDate(record.session).getTime() + utcOffsetMinutes * MINUTE_MS
      );
      const key = bucketKey(local, range.granularity);
      const amounts = buckets.get(key) ?? emptyAmounts();
      addRecord(amounts, record);
      buckets.set(key, amounts);
    }

    return Array.from(buckets, ([bucket, amounts]) => ({
      bucket,
      ...amounts,
    })).sort((a, b) => a.bucket.localeCompare(b.bucket));
  }

  private buildSessions(records: SpendingRecord[]): SpendingSessionRow[] {
    const rows = new Map<string, SpendingSessionRow>();
    for (const record of records) {
      const { session } = record;
      const row = rows.get(session.id) ?? {
        sessionId: session.id,
        name: session.name,
        slug: session.slug,
        startTime: sessionDate(session).toISOString(),
        host: session.host,
        slotCount: 0,
        ...emptyAmounts(),
      };
      row.slotCount += 1;
      addRecord(row, record);
      rows.set(session.id, row);
    }

    return Array.from(rows.values()).sort((a, b) =>
      b.startTime.localeCompare(a.startTime)
    );
  }
}
