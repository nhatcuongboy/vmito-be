import { Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { AuthenticatedUser } from '../../auth/decorators/current-user.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CourtDrawService } from '../services/court-draw.service';

/** Redraw the courts of a saved schedule. */
@ApiTags('tournament-schedule')
@ApiBearerAuth('JWT-auth')
@Controller('tournaments/:tournamentId/court-draws')
@UseGuards(JwtAuthGuard)
export class CourtDrawsController {
  constructor(private readonly courtDraws: CourtDrawService) {}

  @Get()
  getHistory(
    @Param('tournamentId') tournamentId: string,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.courtDraws.getHistory(tournamentId, user.userId, user.role);
  }

  @Post()
  createDraw(
    @Param('tournamentId') tournamentId: string,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.courtDraws.createDraw(tournamentId, user.userId, user.role);
  }

  @Post(':drawId/apply')
  applyDraw(
    @Param('tournamentId') tournamentId: string,
    @Param('drawId') drawId: string,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.courtDraws.applyDraw(
      tournamentId,
      drawId,
      user.userId,
      user.role
    );
  }
}
