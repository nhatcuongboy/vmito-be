import { BadRequestException } from '@nestjs/common';
import { MatchStatus, Prisma } from '@prisma/client';

/** The category's elimination matches (every match outside the group stage). */
export const eliminationMatchesWhere = (categoryId: string) =>
  ({
    categoryId,
    groupId: null,
    round: { not: 'GROUP' },
  }) satisfies Prisma.CategoryMatchWhereInput;

/**
 * Refuse to replace a bracket that is already being played: rebuilding it
 * deletes its matches, and their results with them. Auto-BYE matches (FINISHED
 * with score 'BYE') are seeding artefacts, not results, so they don't count.
 *
 * Call it inside the transaction that replaces the bracket.
 */
export async function assertBracketNotPlayed(
  db: Prisma.TransactionClient,
  categoryId: string
): Promise<void> {
  const played = await db.categoryMatch.count({
    where: {
      ...eliminationMatchesWhere(categoryId),
      OR: [
        { status: MatchStatus.IN_PROGRESS },
        { AND: [{ score: { not: null } }, { score: { not: 'BYE' } }] },
      ],
    },
  });
  if (played > 0) {
    throw new BadRequestException({
      code: 'HAS_SCORED_ELIMINATION',
      message:
        'Cannot regenerate the playoff bracket after a playoff match has been started or scored',
    });
  }
}
