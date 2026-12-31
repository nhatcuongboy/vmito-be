import {
  ArrayUnique,
  IsString,
  IsOptional,
  MaxLength,
  IsBoolean,
  IsEnum,
  IsInt,
  Min,
  Max,
  IsArray,
  ValidateNested,
  Matches,
  IsObject,
  IsUrl,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  ClubJoinPolicy,
  ClubOperationalStatus,
  SportType,
} from '@prisma/client';
import { SanitizeRichText } from '../../common/utils/rich-text.utils';

export class ClubScheduleDto {
  @IsInt()
  @Min(0)
  @Max(6)
  dayOfWeek: number; // 0=CN, 1=T2, 2=T3, 3=T4, 4=T5, 5=T6, 6=T7

  @IsString()
  @Matches(/^\d{2}:\d{2}$/, { message: 'startTime must be in HH:mm format' })
  startTime: string;

  @IsString()
  @Matches(/^\d{2}:\d{2}$/, { message: 'endTime must be in HH:mm format' })
  endTime: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean; // Tắt/bật lịch, mặc định true
}

export class SocialLinksDto {
  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsUrl({}, { message: 'facebook must be a valid URL' })
  facebook?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsUrl({}, { message: 'zalo must be a valid URL' })
  zalo?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsUrl({}, { message: 'tiktok must be a valid URL' })
  tiktok?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsUrl({}, { message: 'instagram must be a valid URL' })
  instagram?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsUrl({}, { message: 'youtube must be a valid URL' })
  youtube?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsUrl({}, { message: 'website must be a valid URL' })
  website?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsUrl({}, { message: 'other must be a valid URL' })
  other?: string;
}

export class CreateClubDto {
  @IsString()
  @MaxLength(50)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  hostName?: string; // Provisional host name for admin-created clubs

  @IsOptional()
  @IsString()
  hostUserId?: string; // Admin can assign a specific user as the initial ADMIN member

  @SanitizeRichText()
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  color?: string;

  @IsOptional()
  @IsBoolean()
  isPublic?: boolean;

  @IsOptional()
  @IsEnum(ClubJoinPolicy)
  joinPolicy?: ClubJoinPolicy;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  maxMembers?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  location?: string;

  @IsOptional()
  @IsString()
  defaultVenueId?: string;

  @IsOptional()
  @IsString()
  image?: string;

  @IsOptional()
  @IsString()
  imagePublicId?: string;

  @IsOptional()
  @IsString()
  logo?: string;

  @IsOptional()
  @IsString()
  logoPublicId?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  images?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  imagePublicIds?: string[];

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(1, { each: true })
  requiredLevels?: number[];

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsEnum(SportType, { each: true })
  sportTypes?: SportType[]; // Sports the club plays; empty = not declared

  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => ClubScheduleDto)
  schedules?: ClubScheduleDto[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SocialLinksDto)
  socialLinks?: SocialLinksDto;

  @IsOptional()
  @IsEnum(ClubOperationalStatus)
  operationalStatus?: ClubOperationalStatus;
}
