import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
} from 'class-validator';
import {
  PAIR_DRAW_STRATEGIES,
  type PairDrawStrategy,
} from '../services/pair-draw';

export class CreatePairDrawDto {
  /** Tournament players to draw from; none may already be in a team here. */
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(512)
  @ArrayUnique()
  @IsString({ each: true })
  playerIds!: string[];

  @IsOptional()
  @IsIn(PAIR_DRAW_STRATEGIES)
  strategy?: PairDrawStrategy;
}
