import { BadRequestException, Injectable } from '@nestjs/common';
import { SportType } from '@prisma/client';
import { FeatureFlagsService } from './feature-flags.service';

/**
 * Sports that stay switched off until their flag is enabled. App versions
 * released before a sport existed cannot parse it, so no record may carry it
 * while those versions are still in use.
 */
const SPORT_FLAGS: Partial<Record<SportType, string>> = {
  [SportType.TENNIS]: 'TENNIS_ENABLED',
};

@Injectable()
export class SportAvailabilityService {
  constructor(private readonly featureFlags: FeatureFlagsService) {}

  async isAvailable(sport: SportType): Promise<boolean> {
    const flag = SPORT_FLAGS[sport];
    return !flag || (await this.featureFlags.isEnabled(flag));
  }

  /**
   * Rejects a sport that is still switched off. Pass `current` on updates so
   * a record that already has the sport stays editable.
   */
  async assertAvailable(
    sport: SportType | null | undefined,
    current?: SportType
  ): Promise<void> {
    if (!sport || sport === current) return;
    if (!(await this.isAvailable(sport))) {
      throw new BadRequestException(`${sport} is not available yet`);
    }
  }
}
