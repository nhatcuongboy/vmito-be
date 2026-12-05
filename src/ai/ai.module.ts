import { Module } from '@nestjs/common';
import { GeminiService } from './gemini.service';
import { AiController } from './ai.controller';
import { PriceRulesExtractionService } from './price-rules-extraction.service';
import { LevelSuggestionService } from './level-suggestion.service';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';

import { GeminiClientService } from './gemini/gemini-client.service';
import { GeminiVenueMatcherService } from './gemini/gemini-venue-matcher.service';
import { GeminiSessionExtractionService } from './gemini/gemini-session-extraction.service';
import { GeminiScheduleExtractionService } from './gemini/gemini-schedule-extraction.service';
@Module({
  imports: [ConfigModule, PrismaModule],
  controllers: [AiController],
  providers: [
    GeminiService,
    GeminiClientService,
    GeminiVenueMatcherService,
    GeminiSessionExtractionService,
    GeminiScheduleExtractionService,
    PriceRulesExtractionService,
    LevelSuggestionService,
  ],
  exports: [GeminiService],
})
export class AiModule {}
