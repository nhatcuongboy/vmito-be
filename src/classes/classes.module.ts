import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { FavoritesModule } from '../favorites/favorites.module';
import { RecommendationsModule } from '../recommendations/recommendations.module';
import { ActivitiesModule } from '../activities/activities.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { ClassRemindersScheduler } from './class-reminders.scheduler';
import { ClassesController } from './classes.controller';
import { ClassesService } from './classes.service';

@Module({
  imports: [
    PrismaModule,
    FavoritesModule,
    RecommendationsModule,
    ActivitiesModule,
    NotificationsModule,
    FeatureFlagsModule,
  ],
  controllers: [ClassesController],
  providers: [ClassesService, ClassRemindersScheduler],
})
export class ClassesModule {}
