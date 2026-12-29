import { IsBoolean } from 'class-validator';

export class UpdateSeasonalThemeDto {
  /** Turning a theme on turns every other theme off. */
  @IsBoolean()
  enabled: boolean;
}
