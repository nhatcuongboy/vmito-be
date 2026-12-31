import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreateGroupDrawDto } from './dto/create-group-draw.dto';
import { CategoryStageDrawService } from './services/category-stage-draw.service';

interface CurrentUserPayload {
  userId: string;
  role?: string;
}

/** Group draws, and the history of group and bracket draws. */
@ApiTags('categories')
@ApiBearerAuth('JWT-auth')
@Controller('categories/:categoryId')
@UseGuards(JwtAuthGuard)
export class CategoryStageDrawsController {
  constructor(private readonly stageDraws: CategoryStageDrawService) {}

  @Get('stage-draws')
  getHistory(
    @Param('categoryId') categoryId: string,
    @CurrentUser() user: CurrentUserPayload
  ) {
    return this.stageDraws.getHistory(categoryId, user.userId, user.role);
  }

  @Post('group-draws')
  createGroupDraw(
    @Param('categoryId') categoryId: string,
    @Body() dto: CreateGroupDrawDto,
    @CurrentUser() user: CurrentUserPayload
  ) {
    return this.stageDraws.createGroupDraw(
      categoryId,
      dto,
      user.userId,
      user.role
    );
  }

  @Post('group-draws/:drawId/confirm')
  confirmGroupDraw(
    @Param('categoryId') categoryId: string,
    @Param('drawId') drawId: string,
    @CurrentUser() user: CurrentUserPayload
  ) {
    return this.stageDraws.confirmGroupDraw(
      categoryId,
      drawId,
      user.userId,
      user.role
    );
  }
}
