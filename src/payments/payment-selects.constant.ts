import { Prisma } from '@prisma/client';

/** Payment record fields returned to clients. */
export const PAYMENT_SELECT = {
  id: true,
  sessionId: true,
  playerId: true,
  registeredByUserId: true,
  hostId: true,
  amount: true,
  paymentMethod: true,
  status: true,
  proofImageUrl: true,
  proofNotes: true,
  hostNotes: true,
  submittedAt: true,
  approvedAt: true,
  rejectedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PaymentRecordSelect;

/** The same, with the player the payment is for. */
export const PAYMENT_WITH_PLAYER_SELECT = {
  ...PAYMENT_SELECT,
  player: {
    select: {
      id: true,
      playerNumber: true,
      name: true,
      gender: true,
      isClubMember: true,
      clubId: true,
      clubFeeApplied: true,
      club: {
        select: {
          id: true,
          name: true,
          color: true,
        },
      },
      user: {
        select: {
          id: true,
          name: true,
          image: true,
        },
      },
    },
  },
} satisfies Prisma.PaymentRecordSelect;
