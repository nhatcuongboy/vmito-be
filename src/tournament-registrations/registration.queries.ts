import { Category, Prisma, TournamentRegistrationStatus } from '@prisma/client';
import { isDoubles } from './registration-eligibility.helper';

type Db = Prisma.TransactionClient;

export const REQUEST_INCLUDE = {
  user: { select: { id: true, name: true, image: true } },
  category: {
    select: {
      id: true,
      name: true,
      type: true,
      registrationMode: true,
      teamSize: true,
    },
  },
} satisfies Prisma.TournamentRegistrationRequestInclude;

/** Cross-tournament lists also need which tournament each request is for. */
export const MY_REQUEST_INCLUDE = {
  ...REQUEST_INCLUDE,
  tournament: {
    select: {
      id: true,
      slug: true,
      name: true,
      coverPhoto: true,
      startDate: true,
      endDate: true,
      status: true,
    },
  },
} satisfies Prisma.TournamentRegistrationRequestInclude;

/** The team a solo player ended up in, seen from that player's request. */
export interface SoloTeam {
  registrationId: string;
  teammates: RegistrationPartner[];
}

export type RegistrationPartner = {
  id: string;
  name: string;
  image: string | null;
};

/**
 * `partnerUserIds` is a scalar array, not a relation, so Prisma cannot include
 * it. Resolve it in one query so clients can show partner names without a
 * lookup per id. Stored order is kept; users deleted since submission drop out.
 */
export async function withPartners<T extends { partnerUserIds: string[] }>(
  db: Pick<Db, 'user'>,
  requests: T[]
): Promise<(T & { partners: RegistrationPartner[] })[]> {
  const ids = [...new Set(requests.flatMap((r) => r.partnerUserIds))];
  const users =
    ids.length === 0
      ? []
      : await db.user.findMany({
          where: { id: { in: ids } },
          select: { id: true, name: true, image: true },
        });
  const byId = new Map(users.map((u) => [u.id, u]));
  return requests.map((request) => ({
    ...request,
    partners: request.partnerUserIds.flatMap((id) => byId.get(id) ?? []),
  }));
}

type SoloFields = {
  categoryId: string;
  isSolo: boolean;
  tournamentPlayerId: string | null;
};

/**
 * Adds `soloTeam` to each request: null until the player has a partner. Read
 * from the teams themselves, because a host may also pair people by hand,
 * change a team's members or delete it.
 */
async function withSoloTeams<T extends SoloFields>(
  db: Pick<Db, 'tournamentPairMember'>,
  requests: T[]
): Promise<(T & { soloTeam: SoloTeam | null })[]> {
  const playerIds = requests.flatMap((r) =>
    r.isSolo && r.tournamentPlayerId ? [r.tournamentPlayerId] : []
  );
  const memberships =
    playerIds.length === 0
      ? []
      : await db.tournamentPairMember.findMany({
          where: { playerId: { in: playerIds } },
          select: {
            playerId: true,
            pair: {
              select: {
                registrations: { select: { id: true, categoryId: true } },
                members: {
                  orderBy: { position: 'asc' },
                  select: {
                    player: { select: { id: true, name: true, image: true } },
                  },
                },
              },
            },
          },
        });
  return requests.map((request) => {
    for (const { playerId, pair } of memberships) {
      if (!request.isSolo || playerId !== request.tournamentPlayerId) continue;
      const registration = pair.registrations.find(
        (r) => r.categoryId === request.categoryId
      );
      if (!registration) continue;
      return {
        ...request,
        soloTeam: {
          registrationId: registration.id,
          teammates: pair.members
            .map((member) => member.player)
            .filter((player) => player.id !== playerId),
        },
      };
    }
    return { ...request, soloTeam: null };
  });
}

/** Everything clients show about a request beyond its own columns. */
export async function withMembers<
  T extends SoloFields & { partnerUserIds: string[] },
>(db: Pick<Db, 'user' | 'tournamentPairMember'>, requests: T[]) {
  return withSoloTeams(db, await withPartners(db, requests));
}

export async function withMembersOne<
  T extends SoloFields & { partnerUserIds: string[] },
>(db: Pick<Db, 'user' | 'tournamentPairMember'>, request: T) {
  const [resolved] = await withMembers(db, [request]);
  return resolved;
}

/** Approved solo players of a category who have no team in it yet. */
export function waitingSoloWhere(
  categoryId: string
): Prisma.TournamentRegistrationRequestWhereInput {
  return {
    categoryId,
    isSolo: true,
    status: TournamentRegistrationStatus.APPROVED,
    tournamentPlayer: {
      is: {
        pairMembers: {
          none: { pair: { registrations: { some: { categoryId } } } },
        },
      },
    },
  };
}

/** Everyone a request would register: requester first, then Vmito partners. */
export function requestUserIds(request: {
  userId: string;
  partnerUserIds: string[];
}): string[] {
  return [request.userId, ...request.partnerUserIds];
}

/** Which of `userIds` already play in the category (as a player or pair member). */
export async function findRegisteredUserIds(
  db: Db,
  categoryId: string,
  userIds: string[]
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const registrations = await db.categoryRegistration.findMany({
    where: {
      categoryId,
      OR: [
        { player: { userId: { in: userIds } } },
        {
          pair: {
            members: { some: { player: { userId: { in: userIds } } } },
          },
        },
      ],
    },
    select: {
      player: { select: { userId: true } },
      pair: {
        select: {
          members: { select: { player: { select: { userId: true } } } },
        },
      },
    },
  });

  const wanted = new Set(userIds);
  const found = new Set<string>();
  for (const registration of registrations) {
    const ids = [
      registration.player?.userId,
      ...(registration.pair?.members.map((m) => m.player.userId) ?? []),
    ];
    for (const id of ids) if (id && wanted.has(id)) found.add(id);
  }
  return [...found];
}

/** A pending request in the category that already involves any of `userIds`. */
export function findPendingConflict(
  db: Db,
  categoryId: string,
  userIds: string[],
  excludeRequestId?: string
) {
  return db.tournamentRegistrationRequest.findFirst({
    where: {
      categoryId,
      status: TournamentRegistrationStatus.PENDING,
      ...(excludeRequestId && { id: { not: excludeRequestId } }),
      OR: [
        { userId: { in: userIds } },
        { partnerUserIds: { hasSome: userIds } },
      ],
    },
    select: { id: true },
  });
}

/** An approved solo player among `userIds` who still waits for a partner. */
export function findWaitingSoloConflict(
  db: Db,
  categoryId: string,
  userIds: string[]
) {
  return db.tournamentRegistrationRequest.findFirst({
    where: { ...waitingSoloWhere(categoryId), userId: { in: userIds } },
    select: { id: true },
  });
}

/** Waiting solo players per category; only teams of two can have any. */
export async function countWaitingSolos(
  db: Pick<Db, 'tournamentRegistrationRequest'>,
  categories: Pick<Category, 'id' | 'registrationMode' | 'teamSize'>[]
): Promise<Map<string, number>> {
  const counts = await Promise.all(
    categories.filter(isDoubles).map(async ({ id }) => {
      const count = await db.tournamentRegistrationRequest.count({
        where: waitingSoloWhere(id),
      });
      return [id, count] as const;
    })
  );
  return new Map(counts);
}

export async function categoryCounts(db: Db, categoryId: string) {
  const [matchCount, registrationCount, waitingSoloCount] = await Promise.all([
    db.categoryMatch.count({ where: { categoryId } }),
    db.categoryRegistration.count({ where: { categoryId } }),
    db.tournamentRegistrationRequest.count({
      where: waitingSoloWhere(categoryId),
    }),
  ]);
  return { matchCount, registrationCount, waitingSoloCount };
}
