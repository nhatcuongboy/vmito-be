import { Prisma } from '@prisma/client';

const STATUS_PRIORITY: Record<string, number> = {
  IN_PROGRESS: 0,
  PREPARING: 1,
  FINISHED: 2,
};

/** Prisma orderBy for the `sortBy` query param shared by session lists. */
export function buildSessionOrderBy(
  sortBy?: string,
  sortOrder?: 'asc' | 'desc'
):
  | Prisma.SessionOrderByWithRelationInput
  | Prisma.SessionOrderByWithRelationInput[] {
  const order = sortOrder || 'asc';
  switch (sortBy) {
    case 'date':
      return { startTime: order };
    case 'created':
      return { createdAt: order };
    case 'price':
      return { feeConfig: { maleFee: order } };
    case 'status':
      // Status sort handled post-fetch (custom priority order)
      return { startTime: 'asc' };
    default:
      return { createdAt: 'desc' };
  }
}

/** Live sessions first, then upcoming, then finished; ties by start time. */
export function sortSessionsByStatus<
  T extends { status: string; startTime: Date | string | null },
>(data: T[]): T[] {
  return data.sort((a, b) => {
    const orderA = STATUS_PRIORITY[a.status] ?? 3;
    const orderB = STATUS_PRIORITY[b.status] ?? 3;
    if (orderA !== orderB) return orderA - orderB;
    const dateA = a.startTime ? new Date(a.startTime).getTime() : 0;
    const dateB = b.startTime ? new Date(b.startTime).getTime() : 0;
    return dateA - dateB;
  });
}
