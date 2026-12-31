import { Type } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsString,
  IsOptional,
  IsEnum,
  IsNumber,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Role, Gender } from '@prisma/client';
import { SportLevelDto } from './sport-level.dto';

export class UpdateUserDto {
  @IsString()
  @IsOptional()
  name?: string;

  @IsString()
  @IsOptional()
  phone?: string;

  @IsEnum(Gender)
  @IsOptional()
  gender?: Gender;

  @IsNumber()
  @Min(1)
  @IsOptional()
  level?: number;

  /** Levels per sport; sports left out keep theirs. */
  @IsOptional()
  @IsArray()
  @ArrayUnique((entry: SportLevelDto) => entry?.sport)
  @ValidateNested({ each: true })
  @Type(() => SportLevelDto)
  sportLevels?: SportLevelDto[];

  @IsString()
  @IsOptional()
  levelDescription?: string;

  @IsString()
  @IsOptional()
  image?: string;

  @IsString()
  @IsOptional()
  imagePublicId?: string;

  @IsString()
  @IsOptional()
  coverPhoto?: string;

  @IsString()
  @IsOptional()
  coverPhotoPublicId?: string;

  @IsString()
  @MinLength(6)
  @IsOptional()
  password?: string;

  @IsEnum(Role)
  @IsOptional()
  role?: Role;
}
