import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  TournamentAccessService,
  ManageScope,
} from '../../common/tournament-access/tournament-access.service';

/** Slug generation and ownership checks shared by the tournament services. */
@Injectable()
export class TournamentCommonService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TournamentAccessService
  ) {}

  private generateSlug(name: string): string {
    return name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // remove diacritics
      .replace(/đ/g, 'd')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  }

  async uniqueSlug(name: string): Promise<string> {
    const base = this.generateSlug(name);
    let slug = base;
    let suffix = 1;
    while (await this.prisma.tournament.findUnique({ where: { slug } })) {
      slug = `${base}-${suffix++}`;
    }
    return slug;
  }

  async assertTournamentOwnership(
    tournamentId: string,
    userId: string,
    role: string | undefined,
    scope: ManageScope
  ) {
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');
    await this.access.assertManageAccess({
      tournamentId,
      hostId: tournament.hostId,
      userId,
      role,
      scope,
    });
    return tournament;
  }
}
