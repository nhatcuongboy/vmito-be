import { Injectable, Logger } from '@nestjs/common';
import { ExtractedScheduleEntry } from '../dto/extract-schedule.dto';
import {
  Language,
  DEFAULT_LANGUAGE,
} from '../../common/constants/language.enum';
import { PrismaService } from '../../prisma/prisma.service';
import { MODEL, getDatePartsInVietnam } from './gemini.constants';
import { SCHEDULE_EXTRACTION_SCHEMA } from './gemini.schemas';
import { RawExtractedScheduleEntry } from './gemini.types';
import { getLanguageInstruction } from './gemini-language.util';
import { normalizeScheduleEntry } from './schedule-normalize.util';
import { GeminiClientService } from './gemini-client.service';

/** Extracts tournament schedule entries from pasted text. */
@Injectable()
export class GeminiScheduleExtractionService {
  private readonly logger = new Logger('GeminiService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: GeminiClientService
  ) {}

  async extractScheduleFromText(
    tournamentId: string,
    text: string,
    language: Language = DEFAULT_LANGUAGE
  ): Promise<ExtractedScheduleEntry[]> {
    if (!this.client.ai) throw new Error('Gemini API key is missing.');

    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
      select: {
        id: true,
        name: true,
        startDate: true,
        endDate: true,
      },
    });
    if (!tournament) {
      throw new Error('Tournament not found.');
    }

    const [categories, courts] = await Promise.all([
      this.prisma.category.findMany({
        where: { tournamentId },
        select: { id: true, name: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.tournamentCourt.findMany({
        where: { tournamentId },
        select: { id: true, courtNumber: true, courtName: true },
        orderBy: { courtNumber: 'asc' },
      }),
    ]);

    const categoryHint = categories.map((c) => `- ${c.name}`).join('\n');
    const courtHint = courts
      .map((c) => {
        const label = c.courtName?.trim()
          ? c.courtName
          : `Sân ${c.courtNumber}`;
        return `- ${label} (#${c.courtNumber})`;
      })
      .join('\n');

    const currentDate = getDatePartsInVietnam();
    const languageInstruction = getLanguageInstruction(language);
    const fallbackYear = (() => {
      const start = tournament.startDate
        ? new Date(tournament.startDate)
        : null;
      const year =
        start && !Number.isNaN(start.getTime())
          ? start.getUTCFullYear()
          : Number.parseInt(currentDate.year, 10);
      return Number.isFinite(year) ? year : new Date().getUTCFullYear();
    })();

    const prompt = `You extract a racket-sport tournament schedule from a free-form text/spreadsheet pasted by a tournament host for Vmito.

${languageInstruction}

Tournament: "${tournament.name}".
Available categories (use the exact name):
${categoryHint || '(none)'}

Available courts (host may reference any of these names or the court number):
${courtHint || '(none)'}

Today (Vietnam timezone): ${currentDate.date}. If the input mentions a date without a year, assume year ${fallbackYear}.

Input the host pasted (may be a table, CSV-like rows, or a plain text list):
"""
${text}
"""

A row may identify the match by ANY of: a match code (e.g. "MD-VB01"), a match number ("Trận N"), or the two opposing teams (e.g. "MD01 vs MD02", "Đội A - Đội B"). Common formats are:
"<category>, <round/group>, <startTime> <date> (<duration>) - <team1> vs <team2> - <court>"
"<category>, <round/group>, <startTime> - <endTime> <date>, <matchCode>, <team1> vs <team2>, <court>"
for example "Đôi nam, Vòng bảng, 13:00 - 13:15 6/6/2026, MD-VB01, MD01 vs MD02, 5" (matchCode = "MD-VB01", court = "5").

For every match assignment that you can clearly identify, return one entry with:
- categoryName: must match one of the listed categories above (copy the exact spelling).
- matchNumber: integer — the "Trận N" / "Match N" number within that category. If only a global match index is mentioned, treat it as the matchNumber. Set to null when the row has no plain match number.
- matchCode: the human-readable match code exactly as written (e.g. "MD-VB01", "M01", "XD-VB03"), typically an alphanumeric token with letters, an optional dash, and digits. This is NOT a team name and NOT a court. Otherwise null.
- team1Code: the first team's name/code exactly as written (e.g. "MD01"), when the row names the two opponents around "vs", "v", "-", "đấu", "gặp". Otherwise null.
- team2Code: the second team's name/code exactly as written (e.g. "MD02"). Otherwise null.
- courtName: the court label exactly as the host wrote it (e.g. "Sân 1", "Court A", or a bare number like "5"). Keep it short.
- date: ISO date string YYYY-MM-DD.
- startTime: 24-hour clock HH:mm (zero-padded). Convert "9h", "9:00 AM", "09h00" to 09:00. Convert "2 PM" to 14:00. For a time range like "13:00 - 13:15", startTime is the first time ("13:00").
- durationMinutes: integer minutes (e.g. 60). For a time range like "13:00 - 13:15", compute the difference (15). Read values like "(10 phút)" / "10 minutes" as 10. If nothing is mentioned, use 60.
- rawLine: copy the source line/row text verbatim so the host can debug.

Strict rules:
- Return JSON only matching the provided schema.
- Do not confuse the three identifiers: matchCode is a code like "MD-VB01"; team1Code/team2Code are the two opponents around "vs"; matchNumber is a plain integer. A row may carry several of them — fill each field independently.
- The round/group label (e.g. "Vòng bảng", "Bán kết", "Group", "Semi Final") is informational only — do not put it in any field, but still use it to locate the match if helpful.
- If a row is a header, a divider, an empty line, or clearly not a match, skip it (do not include it).
- Do not invent matchCode, matchNumber, team names, court, or categoryName. If a field is missing in the source, set it to null.
- Do not include matches that are missing BOTH startTime and date.
- Do not include a row that has none of: matchCode, matchNumber, or both team names (there would be nothing to match it to).
- Preserve the source language for any text values.`;

    const response = await this.client.withRetry(
      () =>
        this.client.ai!.models.generateContent({
          model: MODEL,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: SCHEDULE_EXTRACTION_SCHEMA,
            temperature: 0.1,
          },
        }),
      'extract-schedule'
    );

    const responseText = response.text ?? '';
    let parsed: { entries?: RawExtractedScheduleEntry[] };
    try {
      parsed = JSON.parse(responseText) as {
        entries?: RawExtractedScheduleEntry[];
      };
    } catch (error) {
      this.logger.error('[AI] Failed to parse extract-schedule JSON:', {
        error: error instanceof Error ? error.message : String(error),
        text: responseText,
      });
      throw new Error('AI returned invalid schedule extraction JSON.');
    }

    const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
    return rawEntries
      .map((entry) => normalizeScheduleEntry(entry, fallbackYear))
      .filter((entry): entry is ExtractedScheduleEntry => entry !== null);
  }
}
