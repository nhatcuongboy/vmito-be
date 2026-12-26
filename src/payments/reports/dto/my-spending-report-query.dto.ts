import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { HostReportGranularity } from './host-report-query.dto';

export class MySpendingReportQueryDto {
  @ApiPropertyOptional({
    description:
      'Start of the report range (ISO date). Defaults to 30 days ago.',
  })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({
    description: 'End of the report range (ISO date). Defaults to now.',
  })
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiPropertyOptional({
    enum: HostReportGranularity,
    description: 'Bucket size for the spending series. Defaults to month.',
  })
  @IsOptional()
  @IsEnum(HostReportGranularity)
  granularity?: HostReportGranularity;

  @ApiPropertyOptional({
    description:
      'Caller’s UTC offset in minutes (Vietnam: 420), so an early-morning session lands in the day it was played. Defaults to 0.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(-14 * 60)
  @Max(14 * 60)
  utcOffsetMinutes?: number;

  @ApiPropertyOptional({
    description:
      'Admin only: report on this user instead of the caller. Ignored for other roles.',
  })
  @IsOptional()
  @IsString()
  userId?: string;
}
