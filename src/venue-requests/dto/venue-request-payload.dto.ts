import { ClosureStatus, SportType } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { SanitizeRichText } from '../../common/utils/rich-text.utils';
import {
  MAX_ADDITIONAL_PHONES,
  VenuePhoneDto,
} from '../../venues/dto/venue-phone.dto';

export class SuggestedImageDto {
  @IsString()
  @MaxLength(1000)
  url!: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  publicId?: string;
}

/** Who is claiming a venue and the evidence an admin reviews. */
export class OwnershipClaimDto {
  @IsString()
  @MaxLength(120)
  contactName!: string;

  @IsString()
  @MaxLength(40)
  contactPhone!: string;

  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => SuggestedImageDto)
  proofImages!: SuggestedImageDto[];
}

export class VenueRequestPayloadDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsArray()
  @IsEnum(SportType, { each: true })
  sportTypes?: SportType[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  district?: string;

  // House number + street. Used (together with `address`, when present) to
  // derive `newAddress` server-side — `newAddress` itself is never accepted
  // from the client, it is always computed from street + newDistrict + newCity.
  @IsOptional()
  @IsString()
  @MaxLength(500)
  street?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  newDistrict?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  newCity?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  numberOfCourts?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  openingHours?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  // Extra numbers besides `phone`. Replaces the whole list; [] clears it.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_ADDITIONAL_PHONES)
  @ValidateNested({ each: true })
  @Type(() => VenuePhoneDto)
  additionalPhones?: VenuePhoneDto[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  website?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  locatedWithin?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  bookingPolicy?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  wifiName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  wifiPassword?: string;

  @IsOptional()
  @IsEnum(ClosureStatus)
  closureStatus?: ClosureStatus;

  @SanitizeRichText()
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  // Price-table correction: a photo of the venue's price board.
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  priceImageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  priceImagePublicId?: string;

  // Image correction: suggested venue photos.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => SuggestedImageDto)
  suggestedImages?: SuggestedImageDto[];

  // Ownership claim: contact details and proof images.
  @IsOptional()
  @ValidateNested()
  @Type(() => OwnershipClaimDto)
  claim?: OwnershipClaimDto;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}
