import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import {
  sanitizeEmailHtmlWithPurifier,
  type SanitizeEmailOptions,
  type SanitizeEmailResult,
} from '@/lib/sanitize/mail-html';

let cachedPurifier: ReturnType<typeof createDOMPurify> | null = null;

function getServerDomPurify(): ReturnType<typeof createDOMPurify> {
  if (!cachedPurifier) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    cachedPurifier = createDOMPurify(dom.window as unknown as Window & typeof globalThis);
  }
  return cachedPurifier;
}

export function sanitizeEmailHtmlServer(
  rawHtml: string,
  options: SanitizeEmailOptions = {},
): SanitizeEmailResult {
  return sanitizeEmailHtmlWithPurifier(getServerDomPurify(), rawHtml, options);
}

/**
 * Strips all HTML to clean plain text for previews and fallback text bodies.
 */
export function htmlToPlainText(rawHtml: string): string {
  const { html } = sanitizeEmailHtmlServer(rawHtml, { allowRemoteImages: false });
  const dom = new JSDOM(`<body>${html}</body>`);
  const text = dom.window.document.body.textContent ?? '';
  return text.replace(/\s+/g, ' ').trim();
}
