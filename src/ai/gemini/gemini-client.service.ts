import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenAI, Schema } from '@google/genai';
import { Language } from '../../common/constants/language.enum';
import {
  MODEL,
  GEMINI_MAX_RETRIES,
  GEMINI_INITIAL_DELAY_MS,
} from './gemini.constants';
import { getLanguageInstruction } from './gemini-language.util';

/** Owns the Gemini client: retries, JSON and plain-text generation. */
@Injectable()
export class GeminiClientService {
  private readonly logger = new Logger('GeminiService');

  /** Null when GEMINI_API_KEY is missing; AI features are then disabled. */
  ai: GoogleGenAI | null = null;

  constructor(private readonly configService: ConfigService) {
    const apiKey = this.configService.get<string>('GEMINI_API_KEY');
    if (!apiKey) {
      this.logger.warn(
        'GEMINI_API_KEY not found in environment variables. AI features will be disabled.'
      );
      return;
    }
    this.ai = new GoogleGenAI({ apiKey });
  }

  async withRetry<T>(operation: () => Promise<T>, context: string): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < GEMINI_MAX_RETRIES; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        const isLastAttempt = attempt === GEMINI_MAX_RETRIES - 1;
        if (isLastAttempt) break;

        const delayMs = GEMINI_INITIAL_DELAY_MS * 2 ** attempt;
        this.logger.warn(
          `[AI] ${context} attempt ${attempt + 1} failed: ${error instanceof Error ? error.message : String(error)}. Retrying in ${delayMs}ms...`
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw lastError;
  }

  /** Runs a prompt with a JSON response schema and returns the parsed object. */
  async generateJson<T>(
    prompt: string,
    responseSchema: Schema,
    context: string
  ): Promise<T> {
    if (!this.ai) throw new Error('Gemini API key is missing.');

    const response = await this.withRetry(
      () =>
        this.ai!.models.generateContent({
          model: MODEL,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema,
            temperature: 0.1,
          },
        }),
      context
    );

    const responseText = response.text ?? '';
    try {
      return JSON.parse(responseText) as T;
    } catch (error) {
      this.logger.error(`[AI] Failed to parse ${context} JSON:`, {
        error: error instanceof Error ? error.message : String(error),
        text: responseText,
      });
      throw new Error(`AI returned invalid ${context} JSON.`);
    }
  }

  async generateText(prompt: string, language?: Language): Promise<string> {
    if (!this.ai) throw new Error('Gemini API key is missing.');

    let finalPrompt = prompt;
    if (language) {
      finalPrompt = `${getLanguageInstruction(language)}\n\n${prompt}`;
    }

    const response = await this.ai.models.generateContent({
      model: MODEL,
      contents: finalPrompt,
    });
    return response.text ?? '';
  }
}
