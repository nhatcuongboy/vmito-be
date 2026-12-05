import { Injectable, Logger } from '@nestjs/common';
import { ChatMessageDto } from './dto/extract-session.dto';
import { Language, DEFAULT_LANGUAGE } from '../common/constants/language.enum';
import { MODEL } from './gemini/gemini.constants';
import { VMITO_SYSTEM_PROMPT } from './gemini/vmito-assistant.prompt';
import { getAssistantLanguageInstruction } from './gemini/gemini-language.util';
import { GeminiClientService } from './gemini/gemini-client.service';
import { GeminiSessionExtractionService } from './gemini/gemini-session-extraction.service';
import { GeminiScheduleExtractionService } from './gemini/gemini-schedule-extraction.service';

@Injectable()
export class GeminiService {
  private readonly logger = new Logger('GeminiService');

  constructor(
    private readonly client: GeminiClientService,
    private readonly sessionExtraction: GeminiSessionExtractionService,
    private readonly scheduleExtraction: GeminiScheduleExtractionService
  ) {}

  /** Runs a prompt with a JSON response schema and returns the parsed object. */
  generateJson<T>(
    ...args: Parameters<GeminiClientService['generateJson']>
  ): Promise<T> {
    return this.client.generateJson<T>(...args);
  }

  generateText(...args: Parameters<GeminiClientService['generateText']>) {
    return this.client.generateText(...args);
  }

  extractSessionFromArticle(
    ...args: Parameters<
      GeminiSessionExtractionService['extractSessionFromArticle']
    >
  ) {
    return this.sessionExtraction.extractSessionFromArticle(...args);
  }

  extractScheduleFromText(
    ...args: Parameters<
      GeminiScheduleExtractionService['extractScheduleFromText']
    >
  ) {
    return this.scheduleExtraction.extractScheduleFromText(...args);
  }

  async chatWithAssistant(
    messages: ChatMessageDto[],
    pageContext?: string,
    language: Language = DEFAULT_LANGUAGE
  ): Promise<ReadableStream<Uint8Array>> {
    if (!this.client.ai) throw new Error('Gemini API key is missing.');

    let systemPrompt = `${getAssistantLanguageInstruction(language)}\n\n${VMITO_SYSTEM_PROMPT}`;
    if (pageContext) {
      systemPrompt += `\n\n## Current page context\nThe user is currently on: ${pageContext}`;
    }

    const history = messages.slice(0, -1).map((msg) => ({
      role: msg.role === 'user' ? 'user' : 'model',
      parts: [{ text: msg.content }],
    }));

    const lastMessage = messages[messages.length - 1];

    const chat = this.client.ai.chats.create({
      model: MODEL,
      config: { systemInstruction: systemPrompt },
      history,
    });

    const stream = await chat.sendMessageStream({
      message: lastMessage.content,
    });

    const logger = this.logger;
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const chunk of stream) {
            const text = chunk.text ?? '';
            if (text) controller.enqueue(encoder.encode(text));
          }
        } catch (err) {
          logger.error('Gemini stream error:', err);
        } finally {
          controller.close();
        }
      },
    });
  }
}
