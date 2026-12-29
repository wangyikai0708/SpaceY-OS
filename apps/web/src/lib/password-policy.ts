export interface PasswordAsciiCheckResult {
  hasNonAscii: boolean;
  nonAsciiChars: string[];
  warningMessage: string | null;
}

// Printable ASCII range (0x20 space through 0x7E tilde).
// Characters outside this range (e.g. Chinese punctuation "！", full-width symbols, CJK chars,
// emoji, or control characters) frequently break third-party IMAP/SMTP client authentication.
const NON_PRINTABLE_ASCII_TEST_REGEX = /[^\x20-\x7E]/;
const NON_PRINTABLE_ASCII_MATCH_REGEX = /[^\x20-\x7E]/g;

export function hasNonAsciiCharacters(password: string): boolean {
  return NON_PRINTABLE_ASCII_TEST_REGEX.test(password);
}

export function inspectPasswordAscii(password: string): PasswordAsciiCheckResult {
  if (!password) {
    return {
      hasNonAscii: false,
      nonAsciiChars: [],
      warningMessage: null,
    };
  }

  const matches = password.match(NON_PRINTABLE_ASCII_MATCH_REGEX) ?? [];
  if (matches.length === 0) {
    return {
      hasNonAscii: false,
      nonAsciiChars: [],
      warningMessage: null,
    };
  }

  const uniqueChars = Array.from(new Set(matches));
  const preview = uniqueChars
    .slice(0, 6)
    .map((ch) => (/\s/.test(ch) ? `U+${ch.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')}` : `「${ch}」`))
    .join('、');

  return {
    hasNonAscii: true,
    nonAsciiChars: uniqueChars,
    warningMessage: `检测到密码包含非 ASCII 字符（${preview}），请切换为英文输入法并仅使用半角英文字母、数字和符号，否则可能导致 Apple Mail / Outlook / Thunderbird 等第三方 IMAP/SMTP 客户端认证失败。`,
  };
}
