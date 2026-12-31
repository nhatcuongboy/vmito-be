import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export const MAX_ADDITIONAL_PHONES = 4;

/** An extra contact number of a venue, next to its primary `phone`. */
export class VenuePhoneDto {
  // Landlines have 11 digits and hotlines (1900 xxxx) 8, so not pinned to 10.
  @ApiProperty({ example: '0901234567' })
  @IsString()
  @MaxLength(20)
  @Matches(/^\s*\+?(?:\s*\d){8,15}\s*$/, {
    message: 'number must contain 8-15 digits, with an optional leading +',
  })
  number!: string;

  @ApiProperty({ required: false, example: 'Đặt sân' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  label?: string;
}
