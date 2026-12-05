import { Module, forwardRef } from '@nestjs/common';
import { CourtsController } from './courts.controller';
import { CourtsService } from './courts.service';
import { PrismaModule } from '../prisma/prisma.module';
import { SessionsModule } from '../sessions/sessions.module';
import { AiModule } from '../ai/ai.module';
import { SessionAccessModule } from '../common/session-access/session-access.module';
import { PointsModule } from '../points/points.module';
import { NotificationsModule } from '../notifications/notifications.module';

import { CourtCallsService } from './services/court-calls.service';
import { CourtSelectionService } from './services/court-selection.service';
import { CourtPreSelectionService } from './services/court-pre-selection.service';
import { CourtMatchService } from './services/court-match.service';
import { CourtSuggestionsService } from './services/court-suggestions.service';
@Module({
  imports: [
    PrismaModule,
    forwardRef(() => SessionsModule),
    AiModule,
    SessionAccessModule,
    PointsModule,
    NotificationsModule,
  ],
  controllers: [CourtsController],
  providers: [
    CourtsService,
    CourtCallsService,
    CourtSelectionService,
    CourtPreSelectionService,
    CourtMatchService,
    CourtSuggestionsService,
  ],
  exports: [CourtsService],
})
export class CourtsModule {}
