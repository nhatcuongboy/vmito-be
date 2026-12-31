import { SportType } from '@prisma/client';
import { IsEnum, IsIn, ValidateIf } from 'class-validator';
import { VALID_LEVELS } from '../../common/constants/level.constants';

export class SportLevelDto {
  @IsEnum(SportType)
  sport: SportType;

  /** null clears the level for this sport, so the general one applies again. */
  @ValidateIf((_, value) => value !== null)
  @IsIn(VALID_LEVELS)
  level: number | null;
}
