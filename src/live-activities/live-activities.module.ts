import { Module } from '@nestjs/common';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { PrismaModule } from '../prisma/prisma.module';
import { SessionsGatewayModule } from '../sessions/sessions-gateway.module';
import { LiveActivitiesController } from './live-activities.controller';
import { LiveActivitiesService } from './live-activities.service';
import { LiveActivityPushService } from './live-activity-push.service';
import { LiveActivityRefreshService } from './live-activity-refresh.service';
import { LiveActivitySchedulerService } from './live-activity-scheduler.service';

/** iOS Live Activity of a running session: vmito_app docs/LIVE_ACTIVITY.md. */
@Module({
  imports: [PrismaModule, FeatureFlagsModule, SessionsGatewayModule],
  controllers: [LiveActivitiesController],
  providers: [
    LiveActivitiesService,
    LiveActivityPushService,
    LiveActivityRefreshService,
    LiveActivitySchedulerService,
  ],
})
export class LiveActivitiesModule {}
