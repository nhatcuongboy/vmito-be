import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { VALID_LEVELS } from '../../common/constants/level.constants';
import {
  generateSlug,
  removeVietnameseTones,
} from '../../common/utils/string.utils';

/** Validation and derived fields shared by creating and editing a club. */
@Injectable()
export class ClubInputService {
  constructor(private readonly prisma: PrismaService) {}

  private stripHtmlTags(html: string | null | undefined): string {
    if (!html) return '';
    return html.replace(/<[^>]*>/g, '').trim();
  }

  generateSearchTerms(
    name: string,
    hostName: string | null | undefined,
    description: string | null | undefined,
    location: string | null | undefined,
    venueInfo: string = ''
  ): string {
    const cleanDescription = this.stripHtmlTags(description);
    return removeVietnameseTones(
      `${name} ${hostName || ''} ${cleanDescription} ${location || ''} ${venueInfo}`
    ).toLowerCase();
  }

  validateRequiredLevels(requiredLevels?: number[]) {
    if (requiredLevels === undefined) return;

    if (!Array.isArray(requiredLevels)) {
      throw new BadRequestException('requiredLevels must be an array');
    }

    const invalidLevels = requiredLevels.filter(
      (level) => !VALID_LEVELS.includes(level)
    );

    if (invalidLevels.length > 0) {
      throw new BadRequestException(
        `Invalid level values: ${invalidLevels.join(', ')}. Valid levels are: ${VALID_LEVELS.join(', ')}`
      );
    }
  }

  async uniqueClubSlug(name: string): Promise<string> {
    const base = generateSlug(name);
    const suffix = Math.random().toString(36).substring(2, 7);
    const candidate = `${base}-${suffix}`;
    const existing = await this.prisma.club.findUnique({
      where: { slug: candidate },
    });
    if (existing) return this.uniqueClubSlug(name);
    return candidate;
  }

  async ensureUserExists(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) throw new NotFoundException('User not found');
  }
}
