import { Module, forwardRef } from '@nestjs/common';
import {
  PlayersController,
  SessionPlayersController,
} from './players.controller';
import { PlayersService } from './players.service';
import { PlayerClubMembershipService } from './services/player-club-membership.service';
import { PlayerRosterService } from './services/player-roster.service';
import { PlayerRegistrationService } from './services/player-registration.service';
import { PlayerJoinRequestsService } from './services/player-join-requests.service';
import { PlayerSessionStateService } from './services/player-session-state.service';
import { PlayerSelfService } from './services/player-self.service';
import { PlayerStatsService } from './services/player-stats.service';
import { PrismaModule } from '../prisma/prisma.module';
import { SessionsModule } from '../sessions/sessions.module';
import { FeeModule } from '../fee/fee.module';
import { ClubsModule } from '../clubs/clubs.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SessionAccessModule } from '../common/session-access/session-access.module';
import { FavoritesModule } from '../favorites/favorites.module';

@Module({
  imports: [
    PrismaModule,
    forwardRef(() => SessionsModule),
    FeeModule,
    ClubsModule,
    NotificationsModule,
    SessionAccessModule,
    FavoritesModule,
  ],
  controllers: [PlayersController, SessionPlayersController],
  providers: [
    PlayersService,
    PlayerClubMembershipService,
    PlayerRosterService,
    PlayerRegistrationService,
    PlayerJoinRequestsService,
    PlayerSessionStateService,
    PlayerSelfService,
    PlayerStatsService,
  ],
  exports: [PlayersService],
})
export class PlayersModule {}
