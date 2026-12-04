/**
 * In-memory stand-in for the slice of PrismaService the category bracket code
 * touches (categories, groups, registrations, matches, participants).
 *
 * Specs assert on the resulting rows instead of on individual Prisma calls, so
 * the same expectations hold whether a write goes through `create` or
 * `createMany`, inside or outside `$transaction`. `$transaction` restores the
 * pre-transaction state when its callback throws, mirroring a DB rollback.
 *
 * Test-only: nothing in production imports this file.
 */
export type Row = Record<string, unknown>;
type Where = Record<string, unknown>;
type OrderBy =
  | Record<string, 'asc' | 'desc'>
  | Record<string, 'asc' | 'desc'>[];
type Include = Record<string, unknown> | undefined;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' &&
  v !== null &&
  !(v instanceof Date) &&
  !Array.isArray(v);

/** Prisma ignores `undefined` fields in `data`; so does the fake. */
const defined = (data: Row): Row =>
  Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));

const MATCH_DEFAULTS: Row = {
  groupId: null,
  matchCode: null,
  status: 'SCHEDULED',
  matchFormat: null,
  winnerId: null,
  score: null,
  sets: null,
  pointLog: null,
  courtId: null,
  startTime: null,
  endTime: null,
  bracketType: null,
  winnerNextMatchId: null,
  winnerNextSlot: null,
  loserNextMatchId: null,
  loserNextSlot: null,
  player1Score: null,
  player2Score: null,
  player1Points: null,
  player2Points: null,
  isDraw: false,
  isForfeit: false,
};

const compare = (a: unknown, b: unknown): number => {
  const norm = (v: unknown) =>
    v instanceof Date ? v.getTime() : (v as number | string | null);
  const x = norm(a);
  const y = norm(b);
  if (x === y) return 0;
  if (x === null || x === undefined) return 1; // nulls last (Postgres asc)
  if (y === null || y === undefined) return -1;
  return x < y ? -1 : 1;
};

export class FakeCategoryDb {
  tournaments: Row[] = [];
  categories: Row[] = [];
  groups: Row[] = [];
  registrations: Row[] = [];
  groupRegistrations: Row[] = [];
  matches: Row[] = [];
  participants: Row[] = [];
  /** Set to make the Nth subsequent match/participant write throw. */
  failAfterWrites: number | null = null;
  transactionCount = 0;
  private seq = 0;
  private clock = Date.UTC(2026, 0, 1);

  nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  tick(): Date {
    this.clock += 1000;
    return new Date(this.clock);
  }

  // ─── Seeding helpers ────────────────────────────────────────

  addCategory(data: Row): Row {
    const row = {
      id: this.nextId('cat'),
      tournamentId: 'tour-1',
      name: 'Category',
      type: 'MENS_SINGLE',
      registrationMode: 'INDIVIDUAL',
      teamSize: 1,
      hasGroupStage: false,
      format: 'SINGLE_ELIMINATION',
      formatConfig: null,
      groupCount: null,
      winnersPerGroup: null,
      matchFormat: 'BEST_OF_1',
      eliminationMatchFormat: null,
      thirdPlaceMatch: false,
      ...data,
    };
    this.categories.push(row);
    return row;
  }

  addRegistration(categoryId: string, id: string): Row {
    const row = { id, categoryId, createdAt: this.tick() };
    this.registrations.push(row);
    return row;
  }

  addGroup(categoryId: string, groupNumber: number, regIds: string[]): Row {
    const group = {
      id: this.nextId('group'),
      categoryId,
      groupNumber,
      name: String.fromCharCode(64 + groupNumber),
    };
    this.groups.push(group);
    for (const regId of regIds) {
      this.groupRegistrations.push({
        id: this.nextId('greg'),
        groupId: group.id,
        categoryRegistrationId: regId,
        createdAt: this.tick(),
      });
    }
    return group;
  }

  /** A finished group match where `winner` beats `loser` 21-10. */
  addGroupResult(
    categoryId: string,
    groupId: string,
    matchNumber: number,
    winner: string,
    loser: string
  ): Row {
    const match = this.insertMatch({
      categoryId,
      groupId,
      round: 'GROUP',
      matchNumber,
      status: 'FINISHED',
      winnerId: winner,
      player1Score: 21,
      player2Score: 10,
      sets: [{ setNumber: 1, player1Score: 21, player2Score: 10 }],
      endTime: this.tick(),
    });
    this.insertParticipant({
      matchId: match.id,
      categoryRegistrationId: winner,
      position: 1,
    });
    this.insertParticipant({
      matchId: match.id,
      categoryRegistrationId: loser,
      position: 2,
    });
    return match;
  }

  addMatch(data: Row): Row {
    return this.insertMatch(data);
  }

  // ─── Prisma delegates ───────────────────────────────────────

  readonly category = {
    findUnique: (args: { where: Where; include?: Include }) =>
      Promise.resolve(
        this.categoryWithInclude(this.findCategory(args.where), args.include)
      ),
  };

  readonly categoryGroup = {
    findMany: (args: { where?: Where; orderBy?: OrderBy }) =>
      Promise.resolve(this.query(this.groups, args.where, args.orderBy)),
    findUnique: (args: { where: Where }) =>
      Promise.resolve(this.query(this.groups, args.where)[0] ?? null),
    count: (args: { where?: Where }) =>
      Promise.resolve(this.query(this.groups, args.where).length),
  };

  readonly categoryRegistration = {
    findMany: (args: { where?: Where; orderBy?: OrderBy }) =>
      Promise.resolve(this.query(this.registrations, args.where, args.orderBy)),
    findUnique: (args: { where: Where }) =>
      Promise.resolve(this.query(this.registrations, args.where)[0] ?? null),
  };

  readonly categoryGroupRegistration = {
    findMany: (args: { where?: Where; orderBy?: OrderBy; include?: Include }) =>
      Promise.resolve(
        this.query(this.groupRegistrations, args.where, args.orderBy).map(
          (gr) =>
            args.include?.categoryRegistration
              ? {
                  ...gr,
                  categoryRegistration:
                    this.registrations.find(
                      (r) => r.id === gr.categoryRegistrationId
                    ) ?? null,
                }
              : { ...gr }
        )
      ),
  };

  readonly categoryMatch = {
    findMany: (args: { where?: Where; orderBy?: OrderBy; include?: Include }) =>
      Promise.resolve(
        this.query(this.matches, args.where, args.orderBy).map((m) =>
          this.matchWithInclude(m, args.include)
        )
      ),
    findFirst: (args: {
      where?: Where;
      orderBy?: OrderBy;
      include?: Include;
    }) => {
      const row = this.query(this.matches, args.where, args.orderBy)[0];
      return Promise.resolve(
        row ? this.matchWithInclude(row, args.include) : null
      );
    },
    findUnique: (args: { where: Where; include?: Include }) => {
      const row = this.query(this.matches, args.where)[0];
      return Promise.resolve(
        row ? this.matchWithInclude(row, args.include) : null
      );
    },
    count: (args: { where?: Where }) =>
      Promise.resolve(this.query(this.matches, args.where).length),
    aggregate: (args: { where?: Where }) => {
      const numbers = this.query(this.matches, args.where).map(
        (m) => m.matchNumber as number
      );
      return Promise.resolve({
        _max: { matchNumber: numbers.length ? Math.max(...numbers) : null },
      });
    },
    create: (args: { data: Row; include?: Include }) => {
      const { participants, category, ...rest } = args.data;
      const connect = (category as { connect?: { id: string } } | undefined)
        ?.connect;
      const row = this.insertMatch({
        ...rest,
        categoryId: rest.categoryId ?? connect?.id,
      });
      const nested =
        (participants as { create?: Row[] } | undefined)?.create ?? [];
      for (const p of nested) this.insertParticipant({ ...p, matchId: row.id });
      return Promise.resolve(this.matchWithInclude(row, args.include));
    },
    createMany: (args: { data: Row[] }) => {
      for (const data of args.data) this.insertMatch(data);
      return Promise.resolve({ count: args.data.length });
    },
    update: (args: { where: Where; data: Row; include?: Include }) => {
      const row = this.query(this.matches, args.where)[0];
      if (!row) throw new Error('Record to update not found');
      this.countWrite();
      this.applyData(row, args.data);
      return Promise.resolve(this.matchWithInclude(row, args.include));
    },
    updateMany: (args: { where?: Where; data: Row }) => {
      const rows = this.query(this.matches, args.where);
      for (const row of rows) this.applyData(row, args.data);
      return Promise.resolve({ count: rows.length });
    },
    deleteMany: (args: { where?: Where }) => {
      const doomed = new Set(
        this.query(this.matches, args.where).map((m) => m.id)
      );
      this.matches = this.matches.filter((m) => !doomed.has(m.id));
      this.participants = this.participants.filter(
        (p) => !doomed.has(p.matchId)
      );
      return Promise.resolve({ count: doomed.size });
    },
  };

  readonly categoryMatchParticipant = {
    findFirst: (args: { where?: Where }) =>
      Promise.resolve(this.query(this.participants, args.where)[0] ?? null),
    count: (args: { where?: Where }) =>
      Promise.resolve(this.query(this.participants, args.where).length),
    create: (args: { data: Row }) =>
      Promise.resolve(this.insertParticipant(args.data)),
    createMany: (args: { data: Row[] }) => {
      for (const data of args.data) this.insertParticipant(data);
      return Promise.resolve({ count: args.data.length });
    },
    deleteMany: (args: { where?: Where }) => {
      const doomed = new Set(this.query(this.participants, args.where));
      this.participants = this.participants.filter((p) => !doomed.has(p));
      return Promise.resolve({ count: doomed.size });
    },
  };

  async $transaction<T>(fn: (tx: this) => Promise<T>): Promise<T> {
    this.transactionCount += 1;
    const snapshot = this.snapshot();
    try {
      return await fn(this);
    } catch (error) {
      this.restore(snapshot);
      throw error;
    }
  }

  // ─── Internals ──────────────────────────────────────────────

  private countWrite() {
    if (this.failAfterWrites === null) return;
    if (this.failAfterWrites <= 0) throw new Error('Simulated DB failure');
    this.failAfterWrites -= 1;
  }

  private insertMatch(data: Row): Row {
    this.countWrite();
    const row: Row = {
      ...MATCH_DEFAULTS,
      ...defined(data),
      id: this.nextId('match'),
      createdAt: this.tick(),
    };
    this.matches.push(row);
    return row;
  }

  private insertParticipant(data: Row): Row {
    this.countWrite();
    const row: Row = { ...defined(data), id: this.nextId('part') };
    this.participants.push(row);
    return { ...row };
  }

  private applyData(row: Row, data: Row) {
    for (const [key, value] of Object.entries(defined(data))) {
      if (isObject(value) && 'increment' in value) {
        row[key] = (row[key] as number) + (value.increment as number);
      } else {
        row[key] = value;
      }
    }
  }

  private findCategory(where: Where): Row | null {
    return this.query(this.categories, where)[0] ?? null;
  }

  private categoryWithInclude(row: Row | null, include: Include) {
    if (!row) return null;
    const out: Row = { ...row };
    if (include?.tournament) {
      out.tournament = this.tournaments.find(
        (t) => t.id === row.tournamentId
      ) ?? { id: row.tournamentId, hostId: 'host-1' };
    }
    if (include?.groups) {
      out.groups = this.query(
        this.groups,
        { categoryId: row.id },
        {
          groupNumber: 'asc',
        }
      );
    }
    return out;
  }

  private matchWithInclude(row: Row, include: Include): Row {
    const out: Row = { ...row };
    if (!include) return out;
    if (include.participants) {
      out.participants = this.participants
        .filter((p) => p.matchId === row.id)
        .map((p) => ({
          ...p,
          categoryRegistration:
            this.registrations.find((r) => r.id === p.categoryRegistrationId) ??
            null,
        }));
    }
    if (include.court) out.court = row.courtId ? { id: row.courtId } : null;
    if (include.group) {
      out.group = this.groups.find((g) => g.id === row.groupId) ?? null;
    }
    if (include.category) {
      out.category = this.categories.find((c) => c.id === row.categoryId);
    }
    return out;
  }

  /** Resolve a to-one relation used in nested `where` filters. */
  private relation(row: Row, key: string): Row | undefined {
    if (key === 'category' && 'categoryId' in row) {
      return this.categories.find((c) => c.id === row.categoryId) ?? {};
    }
    if (key === 'match' && 'matchId' in row) {
      return this.matches.find((m) => m.id === row.matchId) ?? {};
    }
    return undefined;
  }

  private matchesWhere(row: Row, where: Where | undefined): boolean {
    if (!where) return true;
    return Object.entries(where).every(([key, cond]) => {
      if (key === 'OR') {
        return (cond as Where[]).some((c) => this.matchesWhere(row, c));
      }
      if (key === 'AND') {
        return (cond as Where[]).every((c) => this.matchesWhere(row, c));
      }
      if (!(key in row)) {
        const related = this.relation(row, key);
        if (related) return this.matchesWhere(related, cond as Where);
      }
      const value = row[key] ?? null;
      if (isObject(cond)) {
        if ('not' in cond && value === (cond.not ?? null)) return false;
        if ('in' in cond && !(cond.in as unknown[]).includes(value)) {
          return false;
        }
        return true;
      }
      return value === (cond ?? null);
    });
  }

  private query(rows: Row[], where?: Where, orderBy?: OrderBy): Row[] {
    const found = rows.filter((r) => this.matchesWhere(r, where));
    const orders = orderBy
      ? Array.isArray(orderBy)
        ? orderBy
        : [orderBy]
      : [];
    if (orders.length === 0) return found;
    return [...found].sort((a, b) => {
      for (const order of orders) {
        for (const [key, dir] of Object.entries(order)) {
          const c = compare(a[key], b[key]);
          if (c !== 0) return dir === 'asc' ? c : -c;
        }
      }
      return 0;
    });
  }

  private snapshot() {
    const copy = (rows: Row[]) => rows.map((r) => ({ ...r }));
    return {
      categories: copy(this.categories),
      groups: copy(this.groups),
      registrations: copy(this.registrations),
      groupRegistrations: copy(this.groupRegistrations),
      matches: copy(this.matches),
      participants: copy(this.participants),
    };
  }

  private restore(s: ReturnType<FakeCategoryDb['snapshot']>) {
    this.categories = s.categories;
    this.groups = s.groups;
    this.registrations = s.registrations;
    this.groupRegistrations = s.groupRegistrations;
    this.matches = s.matches;
    this.participants = s.participants;
  }
}
