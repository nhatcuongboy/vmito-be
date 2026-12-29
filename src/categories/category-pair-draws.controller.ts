import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreatePairDrawDto } from './dto/create-pair-draw.dto';
import { CategoryPairDrawPublishService } from './services/category-pair-draw-publish.service';
import { CategoryPairDrawService } from './services/category-pair-draw.service';

interface CurrentUserPayload {
  userId: string;
  role?: string;
}

/** Random pairing for doubles categories: draw a draft, then apply it. */
@ApiTags('categories')
@ApiBearerAuth('JWT-auth')
@Controller('categories/:categoryId/pair-draws')
@UseGuards(JwtAuthGuard)
export class CategoryPairDrawsController {
  constructor(
    private readonly pairDraws: CategoryPairDrawService,
    private readonly publishing: CategoryPairDrawPublishService
  ) {}

  @Get()
  getHistory(
    @Param('categoryId') categoryId: string,
    @CurrentUser() user: CurrentUserPayload
  ) {
    return this.pairDraws.getHistory(categoryId, user.userId, user.role);
  }

  @Post()
  createDraw(
    @Param('categoryId') categoryId: string,
    @Body() dto: CreatePairDrawDto,
    @CurrentUser() user: CurrentUserPayload
  ) {
    return this.pairDraws.createDraw(categoryId, dto, user.userId, user.role);
  }

  @Post(':drawId/apply')
  applyDraw(
    @Param('categoryId') categoryId: string,
    @Param('drawId') drawId: string,
    @CurrentUser() user: CurrentUserPayload
  ) {
    return this.pairDraws.applyDraw(categoryId, drawId, user.userId, user.role);
  }

  /** Show it on the public results page and tell the players their partner. */
  @Post(':drawId/publish')
  publish(
    @Param('categoryId') categoryId: string,
    @Param('drawId') drawId: string,
    @CurrentUser() user: CurrentUserPayload
  ) {
    return this.publishing.publish(categoryId, drawId, user.userId, user.role);
  }

  @Delete(':drawId/publish')
  unpublish(
    @Param('categoryId') categoryId: string,
    @Param('drawId') drawId: string,
    @CurrentUser() user: CurrentUserPayload
  ) {
    return this.publishing.unpublish(
      categoryId,
      drawId,
      user.userId,
      user.role
    );
  }
}
