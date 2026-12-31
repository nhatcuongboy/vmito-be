import { Module } from '@nestjs/common';
import { CategoriesController } from './categories.controller';
import { CategoryPairDrawsController } from './category-pair-draws.controller';
import { CategoryStageDrawsController } from './category-stage-draws.controller';
import { PublishedPairDrawsController } from './published-pair-draws.controller';
import { CategoriesService } from './categories.service';
import { CATEGORY_SERVICE_PROVIDERS } from './categories.providers';
import { PrismaModule } from '../prisma/prisma.module';
import { TournamentsGatewayModule } from '../tournaments/realtime/tournaments-gateway.module';
import { TournamentAccessModule } from '../common/tournament-access/tournament-access.module';
import { ScheduleModule } from '../tournaments/schedule.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PointsModule } from '../points/points.module';

@Module({
  imports: [
    PrismaModule,
    TournamentsGatewayModule,
    TournamentAccessModule,
    ScheduleModule,
    PointsModule,
    NotificationsModule,
  ],
  controllers: [
    CategoriesController,
    CategoryPairDrawsController,
    CategoryStageDrawsController,
    PublishedPairDrawsController,
  ],
  providers: CATEGORY_SERVICE_PROVIDERS,
  exports: [CategoriesService],
})
export class CategoriesModule {}
