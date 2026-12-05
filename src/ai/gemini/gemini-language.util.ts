import { Language } from '../../common/constants/language.enum';

export function getLanguageInstruction(language: Language): string {
  const languageNames = {
    [Language.VI]: 'Vietnamese (Tiếng Việt)',
    [Language.EN]: 'English',
    [Language.CN]: 'Chinese (中文)',
  };
  return `IMPORTANT: You MUST respond in ${languageNames[language]}. All field values in the JSON response should be in ${languageNames[language]}.`;
}

export function getAssistantLanguageInstruction(language: Language): string {
  const languageNames = {
    [Language.VI]: 'Vietnamese (Tiếng Việt)',
    [Language.EN]: 'English',
    [Language.CN]: 'Chinese (中文)',
  };

  return `## Language rule
You MUST answer in ${languageNames[language]} because this is the user's selected app language.
This rule overrides the language used in the user's message, chat history, or page context.
Only use another language if the user explicitly asks you to translate, compare languages, or explain wording in another language.`;
}
