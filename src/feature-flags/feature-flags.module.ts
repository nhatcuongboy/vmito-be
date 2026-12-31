import { Module } from '@nestjs/common';
import { FeatureFlagsController } from './feature-flags.controller';
import { FeatureFlagsService } from './feature-flags.service';
import { PrismaModule } from '../prisma/prisma.module';
import { SeasonalThemesAdminController } from './seasonal-themes-admin.controller';
import { SeasonalThemesService } from './seasonal-themes.service';
import { SportAvailabilityService } from './sport-availability.service';

@Module({
  imports: [PrismaModule],
  controllers: [FeatureFlagsController, SeasonalThemesAdminController],
  providers: [
    FeatureFlagsService,
    SeasonalThemesService,
    SportAvailabilityService,
  ],
  exports: [FeatureFlagsService, SportAvailabilityService],
})
export class FeatureFlagsModule {}
