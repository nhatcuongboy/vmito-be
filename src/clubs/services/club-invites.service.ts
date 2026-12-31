import { Injectable } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubAccessService } from './club-access.service';

/** The club's shareable invite link. */
@Injectable()
export class ClubInvitesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubAccess: ClubAccessService
  ) {}

  /** No 0/O or 1/I, so a code read aloud or retyped survives. 32 symbols
   * keep `byte % length` unbiased; 8 of them give ~10^12 codes. */
  private static readonly INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  private generateInviteCode(): string {
    const alphabet = ClubInvitesService.INVITE_ALPHABET;
    return Array.from(
      randomBytes(8),
      (b) => alphabet[b % alphabet.length]
    ).join('');
  }

  private readonly inviteSelect = {
    code: true,
    useCount: true,
    createdAt: true,
    updatedAt: true,
  } as const;

  /** The club's live invite, or null when links are off. */
  async getClubInvite(clubId: string, userId: string, userRole?: Role) {
    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);
    return this.prisma.clubInvite.findUnique({
      where: { clubId },
      select: this.inviteSelect,
    });
  }

  async resetClubInvite(clubId: string, userId: string, userRole?: Role) {
    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);
    // A collision on the unique code is astronomically rare; retry anyway
    // rather than surface a 500.
    for (let attempt = 0; ; attempt++) {
      const code = this.generateInviteCode();
      try {
        return await this.prisma.clubInvite.upsert({
          where: { clubId },
          create: { clubId, code },
          update: { code, useCount: 0 },
          select: this.inviteSelect,
        });
      } catch (error) {
        const isCollision =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002';
        if (!isCollision || attempt >= 2) throw error;
      }
    }
  }

  async disableClubInvite(clubId: string, userId: string, userRole?: Role) {
    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);
    await this.prisma.clubInvite.deleteMany({ where: { clubId } });
    return { success: true };
  }
}
