import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RegisterLiveActivityDto } from './dto/register-live-activity.dto';
import { LiveActivitiesService } from './live-activities.service';

@ApiTags('live-activities')
@ApiBearerAuth('JWT-auth')
@Controller('sessions/:sessionId/live-activity')
@UseGuards(JwtAuthGuard)
export class LiveActivitiesController {
  constructor(private readonly liveActivities: LiveActivitiesService) {}

  @Get()
  @ApiOperation({ summary: "The caller's Live Activity state (players only)" })
  @ApiQuery({ name: 'deviceId', required: false })
  getState(
    @Param('sessionId') sessionId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('deviceId') deviceId?: string
  ) {
    return this.liveActivities.getState(sessionId, user.userId, deviceId);
  }

  @Put()
  @ApiOperation({ summary: 'Register or rotate the activity update token' })
  register(
    @Param('sessionId') sessionId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: RegisterLiveActivityDto
  ) {
    return this.liveActivities.register(sessionId, user.userId, dto);
  }

  @Delete(':deviceId')
  @ApiOperation({ summary: 'Stop updating the activity on one device' })
  end(
    @Param('sessionId') sessionId: string,
    @Param('deviceId') deviceId: string,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.liveActivities.end(sessionId, user.userId, deviceId);
  }
}
