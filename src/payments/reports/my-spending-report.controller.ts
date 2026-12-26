import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { resolveActingUserId } from '../acting-user.util';
import { MySpendingReportQueryDto } from './dto';
import { MySpendingReportService } from './my-spending-report.service';

@ApiTags('payments')
@ApiBearerAuth('JWT-auth')
@Controller('payments/me')
@UseGuards(JwtAuthGuard)
export class MySpendingReportController {
  constructor(private readonly service: MySpendingReportService) {}

  @Get('report')
  @ApiOperation({
    summary:
      'What the current user paid and still owes in session fees over a date range',
  })
  @ApiOkResponse({ description: 'Personal spending report' })
  getReport(
    @Query() query: MySpendingReportQueryDto,
    @CurrentUser() user: { userId: string; role: string }
  ) {
    // `query.userId` is honoured for ADMIN only; everyone else gets their own.
    return this.service.getReport(
      resolveActingUserId(user, query.userId),
      query
    );
  }
}
