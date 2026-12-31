import { Controller, Get, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { CategoryPairDrawPublishService } from './services/category-pair-draw-publish.service';

/** Public results page of a tournament's pair draws. */
@ApiTags('tournaments')
@Controller('tournaments/:tournamentId/pair-draws')
export class PublishedPairDrawsController {
  constructor(private readonly publishing: CategoryPairDrawPublishService) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Published pair draws, newest first' })
  list(@Param('tournamentId') tournamentId: string) {
    return this.publishing.listPublished(tournamentId);
  }
}
