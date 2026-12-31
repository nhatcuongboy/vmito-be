import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class RegisterNotificationDeviceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token: string;

  @IsString()
  @IsIn(['ios', 'android'])
  platform: 'ios' | 'android';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  appVersion?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  locale?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  deviceId?: string;

  /**
   * iOS push-to-start token for Live Activities. Omit it to keep the stored
   * one; send an empty string to clear it.
   */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  liveActivityStartToken?: string;
}
