import { Injectable, NotFoundException } from '@nestjs/common';
import { MemberRole, MemberStatus, Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubChangeNotifierService } from './club-change-notifier.service';

/** Deletes a club, detaching its players from past sessions. */
@Injectable()
export class ClubDeleteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly changeNotifier: ClubChangeNotifierService
  ) {}

  /**
   * Delete a club
   */
  async deleteClub(clubId: string, userId: string, userRole?: Role) {
    const club = await this.prisma.club.findFirst({
      where: {
        id: clubId,
        ...(userRole === Role.ADMIN
          ? {}
          : {
              OR: [
                { hostId: userId },
                {
                  members: {
                    some: {
                      userId: userId,
                      role: MemberRole.ADMIN,
                      status: MemberStatus.ACTIVE,
                    },
                  },
                },
              ],
            }),
      },
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    const notifyDeleted = await this.changeNotifier.prepareDeletion(
      club,
      userId
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.player.updateMany({
        where: { clubId },
        data: {
          clubId: null,
          isClubMember: false,
        },
      });

      await tx.club.delete({
        where: { id: clubId },
      });
    });
    void notifyDeleted();

    return { success: true };
  }
}
