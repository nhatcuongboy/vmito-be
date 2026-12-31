import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';

export class CreateGroupDrawDto {
  @IsInt()
  @Min(2)
  groupCount!: number;

  /** Every registration of the category, in seed order when `seeded`. */
  @IsArray()
  @ArrayMinSize(2)
  @ArrayUnique()
  @IsString({ each: true })
  registrationIds!: string[];

  /** Draw pot by pot so the top seeds land in different groups. */
  @IsOptional()
  @IsBoolean()
  seeded?: boolean;
}
