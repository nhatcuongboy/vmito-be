import { Module } from '@nestjs/common';
import { FeatureFlagsController } from './feature-flags.controller';
import { FeatureFlagsService } from './feature-flags.service';
import { PrismaModule } from '../prisma/prisma.module';
import { SeasonalThemesAdminController } from './seasonal-themes-admin.controller';
import { SeasonalThemesService } from './seasonal-themes.service';

@Module({
  imports: [PrismaModule],
  controllers: [FeatureFlagsController, SeasonalThemesAdminController],
  providers: [FeatureFlagsService, SeasonalThemesService],
  exports: [FeatureFlagsService],
})
export class FeatureFlagsModule {}
