// i18n error messages
export const ERROR_MESSAGES: Record<string, Record<string, string>> = {
  vi: {
    userAlreadyExists: 'Người dùng đã tồn tại',
    unexpectedError: 'Có lỗi xảy ra. Vui lòng thử lại.',
  },
  en: {
    userAlreadyExists: 'User already exists',
    unexpectedError: 'An error occurred. Please try again.',
  },
  cn: {
    userAlreadyExists: '用户已存在',
    unexpectedError: '发生错误。请重试。',
  },
};

export const getErrorMessage = (key: string, locale?: string): string => {
  const lang = locale && ERROR_MESSAGES[locale] ? locale : 'en';
  return ERROR_MESSAGES[lang][key] || ERROR_MESSAGES['en'][key];
};

export const PASSWORD_RESET_IDENTIFIER_PREFIX = 'password-reset:';
export const PASSWORD_RESET_SUCCESS_MESSAGE =
  'If this email is valid, password reset instructions will be sent.';
export const WEB_VIEW_CODE_TTL_MS = 60 * 1000;
export const WEB_VIEW_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export function maskEmail(email: string): string {
  if (!email || !email.includes('@')) return email;
  const [localPart, domain] = email.split('@');
  if (localPart.length <= 2) {
    return `${localPart[0]}*@${domain}`;
  }
  const firstChar = localPart[0];
  const lastChar = localPart[localPart.length - 1];
  return `${firstChar}***${lastChar}@${domain}`;
}
