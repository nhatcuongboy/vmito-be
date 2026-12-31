import {
  Body,
  Controller,
  Get,
  Param,
  ParseEnumPipe,
  Patch,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AdminGuard } from '../auth/guards/admin.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SeasonalThemeStatusDto } from './dto/seasonal-theme-status.dto';
import { UpdateSeasonalThemeDto } from './dto/update-seasonal-theme.dto';
import { SeasonalTheme } from './seasonal-themes.constants';
import { SeasonalThemesService } from './seasonal-themes.service';

interface CurrentUserPayload {
  userId: string;
  email?: string;
  name?: string;
}

@ApiTags('feature-flags')
@ApiBearerAuth('JWT-auth')
@Controller('admin/seasonal-themes')
@UseGuards(JwtAuthGuard, AdminGuard)
export class SeasonalThemesAdminController {
  constructor(private readonly seasonalThemes: SeasonalThemesService) {}

  @Get()
  @ApiOperation({ summary: 'List the app seasonal themes and their state' })
  list(): Promise<SeasonalThemeStatusDto[]> {
    return this.seasonalThemes.list();
  }

  @Patch(':theme')
  @ApiOperation({
    summary: 'Turn a seasonal theme on (turning the others off) or off',
  })
  @ApiParam({ name: 'theme', enum: SeasonalTheme })
  setEnabled(
    @Param('theme', new ParseEnumPipe(SeasonalTheme)) theme: SeasonalTheme,
    @Body() dto: UpdateSeasonalThemeDto,
    @CurrentUser() user: CurrentUserPayload
  ): Promise<SeasonalThemeStatusDto[]> {
    return this.seasonalThemes.setEnabled(theme, dto.enabled, user);
  }
}
