import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { MemberStatus } from '@prisma/client';

/** Resolves a player's club membership (monthly member / fee tier) for a session. */
@Injectable()
export class PlayerClubMembershipService {
  constructor(private readonly prisma: PrismaService) {}

  async resolveClubMembershipForPlayer(input: {
    sessionClubId?: string | null;
    sessionStartTime?: Date | null;
    userId?: string | null;
    profileId?: string | null;
    isClubMember?: boolean;
    clubId?: string | null;
    currentIsClubMember?: boolean;
    currentClubId?: string | null;
  }): Promise<{
    isClubMember: boolean;
    clubId: string | null;
    clubFeeApplied: boolean;
  }> {
    const hasExplicitClubOverride =
      input.isClubMember !== undefined || input.clubId !== undefined;

    if (hasExplicitClubOverride) {
      const isClubMember = input.isClubMember ?? Boolean(input.clubId);
      const clubId = isClubMember ? input.clubId || null : null;
      return {
        isClubMember,
        clubId,
        clubFeeApplied: false,
      };
    }

    if (input.currentIsClubMember || input.currentClubId) {
      const isClubMember = Boolean(input.currentIsClubMember);
      const clubId = isClubMember ? input.currentClubId || null : null;
      return {
        isClubMember,
        clubId,
        clubFeeApplied: false,
      };
    }

    // Check by profile if session belongs to a club
    if (input.sessionClubId && input.profileId) {
      const profile = await this.prisma.hostPlayerProfile.findUnique({
        where: { id: input.profileId },
        select: { clubId: true, status: true },
      });
      if (
        profile &&
        profile.status === 'ACTIVE' &&
        profile.clubId === input.sessionClubId
      ) {
        return {
          isClubMember: true,
          clubId: input.sessionClubId,
          clubFeeApplied: false,
        };
      }
    }

    if (!input.sessionClubId || !input.userId || !input.sessionStartTime) {
      return {
        isClubMember: false,
        clubId: null,
        clubFeeApplied: false,
      };
    }

    // The club fixed fee is for the host's monthly fixed members of the
    // session's month only — the same rule the host add-player picker
    // applies. An ordinary ACTIVE member who self-registers pays the
    // session fee. Month is derived exactly like ClubsService
    // .getPerSessionFee so both sides agree on the boundary.
    const month = input.sessionStartTime.getMonth() + 1;
    const year = input.sessionStartTime.getFullYear();
    const [clubMember, monthlyMember] = await Promise.all([
      this.prisma.clubMember.findUnique({
        where: {
          clubId_userId: {
            clubId: input.sessionClubId,
            userId: input.userId,
          },
        },
        select: { status: true },
      }),
      this.prisma.clubMonthlyMember.findUnique({
        where: {
          clubId_userId_month_year: {
            clubId: input.sessionClubId,
            userId: input.userId,
            month,
            year,
          },
        },
        select: { id: true },
      }),
    ]);

    const isClubMember =
      clubMember?.status === MemberStatus.ACTIVE && monthlyMember !== null;
    return {
      isClubMember,
      clubId: isClubMember ? input.sessionClubId : null,
      clubFeeApplied: false,
    };
  }
}
