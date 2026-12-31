import {
  IsHexadecimal,
  IsNotEmpty,
  IsString,
  MaxLength,
} from 'class-validator';

export class RegisterLiveActivityDto {
  /** The same installation id the app sends to POST /notifications/devices. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  deviceId: string;

  /** ActivityKit's update token, as hex. */
  @IsHexadecimal()
  @MaxLength(512)
  pushToken: string;
}
