import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { PlayersService } from './players.service';
import { CreatePlayerDto } from './dto/create-player.dto';
import { UpdatePlayerDto } from './dto/update-player.dto';
import { ConfirmPlayerDto } from './dto/confirm-player.dto';
import { UpdatePlayerInSessionDto } from './dto/update-player-in-session.dto';
import { JoinByCodeDto } from './dto/join-by-code.dto';
import { BatchUpdateStatusDto } from './dto/batch-update-status.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { Public } from '../auth/decorators/public.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { SessionStatus } from '@prisma/client';
import { SessionAccessService } from '../common/session-access/session-access.service';

@ApiTags('players')
@ApiBearerAuth('JWT-auth')
@Controller('players')
@UseGuards(JwtAuthGuard)
export class PlayersController {
  constructor(
    private readonly playersService: PlayersService,
    private readonly sessionAccess: SessionAccessService
  ) {}

  // ============ Public Endpoints (must come before :id routes) ============

  @Public()
  @Get('check-code')
  @ApiOperation({ summary: 'Check if code is player code or session code' })
  checkCode(@Query('code') code: string) {
    return this.playersService.checkCode(code);
  }

  @Public()
  @Post('join-by-code')
  @ApiOperation({ summary: 'Join session by code (guest)' })
  joinByCode(@Body() joinByCodeDto: JoinByCodeDto) {
    return this.playersService.joinByCode(joinByCodeDto);
  }

  @Public()
  @Get('status')
  @ApiOperation({ summary: 'Get player status by guest token' })
  getPlayerStatus(@Query('token') token: string) {
    return this.playersService.getPlayerStatus(token);
  }

  @Public()
  @Get('guest/:id')
  @ApiOperation({ summary: 'Get player info for guest confirm flow' })
  getPlayerForGuest(@Param('id') id: string, @Query('code') code?: string) {
    return this.playersService.getPlayerForGuest(id, code);
  }

  @Public()
  @Get('guest/:id/status')
  @ApiOperation({ summary: 'Get player status with joinCode verification' })
  getPlayerStatusById(@Param('id') id: string, @Query('code') code: string) {
    return this.playersService.getPlayerStatusById(id, code);
  }

  // ============ Authenticated Endpoints ============

  @Get('host-recent')
  @ApiOperation({
    summary: 'Get recent players and roster for host to re-use in sessions',
  })
  getHostRecentPlayers(
    @CurrentUser() user: { userId: string; role: string },
    @Query('clubId') clubId?: string,
    @Query('search') search?: string
  ) {
    return this.playersService.getHostRecentPlayers(
      user.userId,
      clubId,
      search
    );
  }

  // Declared before the `:id` routes so "host-recent-users" is not read as an id.
  @Get('host-recent-users')
  @ApiOperation({
    summary:
      'Get system users most recently added to the host sessions (newest first)',
  })
  getHostRecentUsers(
    @CurrentUser() user: { userId: string },
    @Query('limit') limit?: string
  ) {
    return this.playersService.getHostRecentUsers(
      user.userId,
      limit ? parseInt(limit, 10) : undefined
    );
  }

  @Get('pending-requests')
  @ApiOperation({ summary: 'Get pending player requests for host' })
  getPendingRequests(
    @CurrentUser() user: { userId: string },
    @Query('page') page?: string,
    @Query('limit') limit?: string
  ) {
    return this.playersService.findPendingRequests(
      user.userId,
      page ? parseInt(page, 10) : undefined,
      limit ? parseInt(limit, 10) : undefined
    );
  }

  @Get('pending-requests/count')
  @ApiOperation({ summary: 'Get count of pending player requests for host' })
  getPendingRequestsCount(@CurrentUser() user: { userId: string }) {
    return this.playersService.countPendingRequests(user.userId);
  }

  @Get('pending-requests/:id')
  @ApiOperation({ summary: 'Get a pending player request detail for host' })
  getPendingRequestById(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    return this.playersService.findPendingRequestById(
      id,
      user.userId,
      user.role
    );
  }

  @Post('pending-requests/batch')
  @ApiOperation({ summary: 'Batch approve or reject pending player requests' })
  batchUpdateStatus(
    @Body() dto: BatchUpdateStatusDto,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    return this.playersService.batchUpdatePlayerStatus(
      dto.playerIds,
      dto.status,
      user.userId,
      user.role
    );
  }

  @Get('me/sessions')
  @ApiOperation({
    summary: 'Get all sessions that the current user has participated in',
  })
  getMySessions(
    @CurrentUser() user: { userId: string },
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('searchQuery') searchQuery?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: 'asc' | 'desc',
    @Query('status') status?: string,
    @Query('excludeStatuses') excludeStatusesRaw?: string,
    @Query('favoriteOnly') favoriteOnly?: string
  ) {
    if (!user || typeof user.userId !== 'string') {
      throw new Error('Invalid user object');
    }
    const excludeStatuses = excludeStatusesRaw
      ? (excludeStatusesRaw.split(',') as SessionStatus[])
      : undefined;
    return this.playersService.getMySessions(user.userId, {
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      searchQuery,
      sortBy,
      sortOrder,
      status,
      excludeStatuses,
      favoriteOnly: favoriteOnly === 'true',
    });
  }

  @Get('me/registrations')
  @ApiOperation({
    summary: 'Get current user registration status across all sessions',
  })
  getMyRegistrations(@CurrentUser() user: { userId: string }) {
    if (!user || typeof user.userId !== 'string') {
      throw new Error('Invalid user object');
    }
    return this.playersService.getUserRegistrations(user.userId);
  }

  @Get('me/join-requests')
  @ApiOperation({
    summary: 'Get join requests submitted by the current user',
  })
  getMyJoinRequests(
    @CurrentUser() user: { userId: string },
    @Query('page') page?: string,
    @Query('limit') limit?: string
  ) {
    return this.playersService.getMyJoinRequests(
      user.userId,
      page ? parseInt(page, 10) : undefined,
      limit ? parseInt(limit, 10) : undefined
    );
  }

  @Delete('me/join-requests/:sessionId')
  @ApiOperation({ summary: 'Withdraw current user pending join request' })
  withdrawMyJoinRequest(
    @Param('sessionId') sessionId: string,
    @CurrentUser() user: { userId: string }
  ) {
    return this.playersService.withdrawMyJoinRequest(user.userId, sessionId);
  }

  @Delete('me/join-requests/:sessionId/:playerId')
  @ApiOperation({
    summary: 'Withdraw one pending player registered by the current user',
  })
  withdrawMyJoinRequestPlayer(
    @Param('sessionId') sessionId: string,
    @Param('playerId') playerId: string,
    @CurrentUser() user: { userId: string }
  ) {
    return this.playersService.withdrawMyJoinRequestPlayer(
      user.userId,
      sessionId,
      playerId
    );
  }

  @Post('link-account')
  async linkAccount(
    @Body() body: { playerId: string; userId: string },
    @CurrentUser() user: { userId: string; role: string }
  ) {
    // A user may link a player slot to their own account; anything else is a
    // host/admin action on the owning session.
    if (body.userId !== user.userId) {
      await this.sessionAccess.assertPlayerSessionHost(
        body.playerId,
        user.userId,
        user.role
      );
    }
    return this.playersService.linkAccount(body.playerId, body.userId);
  }

  // ============ Parameterized Routes (must come last) ============

  @Get(':id')
  findOne(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    return this.playersService.findOne(id, user);
  }

  @Put(':id')
  async update(
    @Param('id') id: string,
    @Body() updatePlayerDto: UpdatePlayerDto,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertPlayerSelfOrSessionAccess(
      id,
      user.userId,
      user.role,
      'PLAYERS'
    );
    return this.playersService.update(id, updatePlayerDto);
  }

  @Delete(':id')
  async remove(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertPlayerRemovalAccess(
      id,
      user.userId,
      user.role
    );
    return this.playersService.remove(id);
  }

  // The code is a query parameter, like on the other guest routes: a body field
  // unknown to an older API is rejected with 400.
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Post(':id/confirm')
  @ApiOperation({
    summary: 'Confirm player info (player code, the player, or the host)',
  })
  async confirm(
    @Param('id') id: string,
    @Body() confirmPlayerDto: ConfirmPlayerDto,
    @Query('code') code?: string,
    @CurrentUser() user?: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertPlayerConfirmAccess(id, code, user);
    return this.playersService.confirm(id, confirmPlayerDto);
  }
}

// Session Players Controller - for endpoints under /sessions/:id/players
@Controller('sessions/:sessionId/players')
@UseGuards(JwtAuthGuard)
export class SessionPlayersController {
  constructor(
    private readonly playersService: PlayersService,
    private readonly sessionAccess: SessionAccessService
  ) {}

  private touchesAccountOrApproval(player: UpdatePlayerInSessionDto): boolean {
    const raw = player as { registrationStatus?: unknown; userId?: unknown };
    return raw.registrationStatus !== undefined || raw.userId !== undefined;
  }

  @Post()
  async create(
    @Param('sessionId') sessionId: string,
    @Body() createPlayerDto: CreatePlayerDto,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertSessionAccess(
      sessionId,
      user.userId,
      user.role,
      'PLAYERS'
    );
    await this.sessionAccess.assertNotOwnSessionRecord(
      sessionId,
      user.userId,
      user.role,
      [createPlayerDto.userId]
    );
    return this.playersService.createInSession(sessionId, createPlayerDto);
  }

  @Post('bulk')
  async createBulk(
    @Param('sessionId') sessionId: string,
    @Body() playersData: CreatePlayerDto[],
    @CurrentUser() user: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertSessionAccess(
      sessionId,
      user.userId,
      user.role,
      'PLAYERS'
    );
    await this.sessionAccess.assertNotOwnSessionRecord(
      sessionId,
      user.userId,
      user.role,
      playersData.map((player) => player.userId)
    );
    return this.playersService.createBulkInSession(sessionId, playersData);
  }

  @Get('bulk')
  @ApiOperation({ summary: 'Get bulk players info for a session' })
  async getBulkPlayersInfo(
    @Param('sessionId') sessionId: string,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertSessionAccess(
      sessionId,
      user.userId,
      user.role,
      'PLAYERS'
    );
    return this.playersService.getBulkPlayersInfo(sessionId);
  }

  @Patch('bulk-update')
  @ApiOperation({ summary: 'Bulk update players in a session' })
  async bulkUpdatePlayers(
    @Param('sessionId') sessionId: string,
    @Body() body: { players: UpdatePlayerInSessionDto[] },
    @CurrentUser() user: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertSessionAccess(
      sessionId,
      user.userId,
      user.role,
      'PLAYERS'
    );
    // This route writes the body straight to the row, so a co-host could
    // approve or re-link themselves here without the self-approval check.
    if (body.players.some((player) => this.touchesAccountOrApproval(player))) {
      await this.sessionAccess.assertSessionHost(
        sessionId,
        user.userId,
        user.role
      );
    }
    return this.playersService.bulkUpdatePlayers(sessionId, body.players);
  }

  @Post('register')
  register(
    @Param('sessionId') sessionId: string,
    @Body() body: { players: CreatePlayerDto[]; accessCode?: string },
    @Query('accessCode') queryAccessCode: string | undefined,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    return this.playersService.registerPlayers(
      sessionId,
      user.userId,
      body.players,
      user.role,
      body.accessCode || queryAccessCode
    );
  }

  @Patch('toggle-inactive')
  async toggleInactive(
    @Param('sessionId') sessionId: string,
    @Body() body: { playerId: string },
    @CurrentUser() user: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertSessionAccess(
      sessionId,
      user.userId,
      user.role,
      'PLAYERS'
    );
    return this.playersService.toggleInactive(sessionId, body.playerId);
  }

  @Patch('check-in')
  @ApiOperation({ summary: 'Check a player in (host only)' })
  async checkIn(
    @Param('sessionId') sessionId: string,
    @Body() body: { playerId: string },
    @CurrentUser() user: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertSessionAccess(
      sessionId,
      user.userId,
      user.role,
      'PLAYERS'
    );
    return this.playersService.checkIn(sessionId, body.playerId);
  }

  @Patch(':playerId/status')
  @ApiOperation({ summary: 'Approve or reject a player registration' })
  updatePlayerStatus(
    @Param('sessionId') sessionId: string,
    @Param('playerId') playerId: string,
    @Body() body: { status: 'APPROVED' | 'REJECTED' },
    @CurrentUser() user: { userId: string; role: string }
  ) {
    return this.playersService.updatePlayerStatus(
      sessionId,
      playerId,
      body.status,
      user.userId,
      user.role
    );
  }

  @Patch(':playerId')
  async updatePlayerInSession(
    @Param('sessionId') sessionId: string,
    @Param('playerId') playerId: string,
    @Body() updateDto: UpdatePlayerInSessionDto,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertSessionAccess(
      sessionId,
      user.userId,
      user.role,
      'PLAYERS'
    );
    if (this.touchesAccountOrApproval(updateDto)) {
      await this.sessionAccess.assertSessionHost(
        sessionId,
        user.userId,
        user.role
      );
    }
    return this.playersService.updatePlayerInSession(
      sessionId,
      playerId,
      updateDto
    );
  }

  @Delete(':playerId')
  async removePlayerFromSession(
    @Param('sessionId') sessionId: string,
    @Param('playerId') playerId: string,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    await this.sessionAccess.assertPlayerRemovalAccess(
      playerId,
      user.userId,
      user.role
    );
    return this.playersService.removePlayerFromSession(sessionId, playerId);
  }

  @Get('me')
  @ApiOperation({
    summary: "Get current user's registered players for this session",
  })
  getMyPlayersForSession(
    @Param('sessionId') sessionId: string,
    @CurrentUser() user: { userId: string }
  ) {
    if (!user || typeof user.userId !== 'string') {
      throw new Error('Invalid user object');
    }
    return this.playersService.getMyPlayersForSession(sessionId, user.userId);
  }

  @Public()
  @Get('statistics')
  getPlayerStatistics(
    @Param('sessionId') sessionId: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: 'asc' | 'desc',
    @Query('gender') gender?: string,
    @Query('level') level?: string,
    @Query('status') status?: string
  ) {
    return this.playersService.getPlayerStatistics(sessionId, {
      sortBy,
      sortOrder,
      gender,
      level,
      status,
    });
  }
}
