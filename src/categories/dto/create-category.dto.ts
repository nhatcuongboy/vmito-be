import {
  IsString,
  IsIn,
  IsOptional,
  IsInt,
  IsBoolean,
  Min,
  Max,
} from 'class-validator';

export class CreateCategoryDto {
  @IsString()
  name: string;

  @IsIn([
    'MENS_SINGLE',
    'WOMENS_SINGLE',
    'MENS_DOUBLE',
    'WOMENS_DOUBLE',
    'MIXED_DOUBLE',
    'CUSTOM',
  ])
  type: string;

  @IsOptional()
  @IsIn([
    'ROUND_ROBIN',
    'SINGLE_ELIMINATION',
    'ROUND_ROBIN_TO_SE',
    'DOUBLE_ELIMINATION',
  ])
  format?: string;

  @IsOptional()
  @IsIn(['INDIVIDUAL', 'TEAM'])
  registrationMode?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  teamSize?: number;

  @IsOptional()
  @IsIn(['BEST_OF_1', 'BEST_OF_3', 'BEST_OF_5'])
  matchFormat?: string;

  // ─── Per-set scoring rules (optional; defaults to BWF 21 / win-by-2 / cap 30) ──
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(99)
  pointsToWin?: number;

  @IsOptional()
  @IsBoolean()
  winByTwo?: boolean;

  /** Null = no hard cap. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(99)
  pointCap?: number | null;

  // ─── Per-stage scoring overrides (null = inherit) ──────────────────
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(99)
  knockoutPointsToWin?: number | null;

  @IsOptional()
  @IsBoolean()
  knockoutWinByTwo?: boolean | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(99)
  knockoutPointCap?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(99)
  finalPointsToWin?: number | null;

  @IsOptional()
  @IsBoolean()
  finalWinByTwo?: boolean | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(99)
  finalPointCap?: number | null;

  // ─── Self-registration ──────────────────────────────────────────────
  /** Accept user registration requests while the tournament is open. */
  @IsOptional()
  @IsBoolean()
  registrationEnabled?: boolean;

  /** Maximum approved registrations; null = unlimited. */
  @IsOptional()
  @IsInt()
  @Min(1)
  maxRegistrations?: number | null;

  /** Doubles: accept players without a partner, for the organizer to pair. */
  @IsOptional()
  @IsBoolean()
  allowSoloRegistration?: boolean;
}
