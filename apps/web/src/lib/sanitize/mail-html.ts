import type DOMPurifyModule from 'dompurify';

export interface SanitizeEmailOptions {
  allowRemoteImages?: boolean;
}

export interface SanitizeEmailResult {
  html: string;
  blockedRemoteImageCount: number;
  totalRemoteImageCount: number;
}

const DANGEROUS_EXTENSIONS = new Set([
  '.exe',
  '.msi',
  '.bat',
  '.cmd',
  '.com',
  '.scr',
  '.pif',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.mjs',
  '.cjs',
  '.wsf',
  '.wsh',
  '.ps1',
  '.sh',
  '.html',
  '.htm',
  '.hta',
  '.xhtml',
  '.svg',
  '.jar',
  '.apk',
  '.dmg',
  '.iso',
  '.lnk',
  '.reg',
]);

export function isDangerousAttachmentFilename(filename: string): boolean {
  const trimmed = filename.trim().toLowerCase();
  const dot = trimmed.lastIndexOf('.');
  if (dot < 0) return false;
  return DANGEROUS_EXTENSIONS.has(trimmed.slice(dot));
}

export function sanitizeAttachmentFilename(filename: string): string {
  // Strip path separators, control chars, quotes and CR/LF to prevent header injection
  const cleaned = filename
    .replace(/[\r\n\t\0]/g, '')
    .replace(/[\\/]/g, '_')
    .replace(/["<>|:*?]/g, '_')
    .trim();
  return cleaned.slice(0, 180) || 'attachment.bin';
}

const SAFE_URI_REGEX =
  /^(?:(?:https?|mailto|tel|cid):|data:image\/(?:png|jpe?g|gif|webp);base64,|#|\/(?!\/))/i;

const REMOTE_URL_REGEX = /^(?:https?:\/\/|\/\/)/i;
const CSS_URL_REGEX = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;

const FORBID_TAGS = [
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'meta',
  'base',
  'link',
  'style',
  'noscript',
  'svg',
  'math',
  'audio',
  'video',
  'source',
  'canvas',
  'portal',
  'template',
];

const FORBID_ATTR = [
  'onerror',
  'onload',
  'onclick',
  'ondblclick',
  'onmousedown',
  'onmouseup',
  'onmouseover',
  'onmousemove',
  'onmouseout',
  'onmouseenter',
  'onmouseleave',
  'onfocus',
  'onblur',
  'onchange',
  'onsubmit',
  'onkeydown',
  'onkeyup',
  'onkeypress',
  'onanimationstart',
  'ontoggle',
  'onpointerenter',
  'srcdoc',
  'formaction',
  'xlink:href',
  'dynsrc',
  'lowsrc',
];

type DomPurifyLike = Pick<typeof DOMPurifyModule, 'sanitize'>;

export function sanitizeEmailHtmlWithPurifier(
  purify: DomPurifyLike,
  rawHtml: string,
  options: SanitizeEmailOptions = {},
): SanitizeEmailResult {
  const allowRemoteImages = Boolean(options.allowRemoteImages);
  if (!rawHtml || !rawHtml.trim()) {
    return { html: '', blockedRemoteImageCount: 0, totalRemoteImageCount: 0 };
  }

  const sanitizedBody = purify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS,
    FORBID_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: SAFE_URI_REGEX,
    RETURN_DOM: true,
  }) as HTMLElement;

  let blockedRemoteImageCount = 0;
  let totalRemoteImageCount = 0;

  // 1. Harden links
  const anchors = sanitizedBody.querySelectorAll('a');
  anchors.forEach((a) => {
    const href = (a.getAttribute('href') ?? '').trim();
    if (href && !SAFE_URI_REGEX.test(href)) {
      a.removeAttribute('href');
    } else if (href) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer nofollow');
    }
  });

  // 2. Inspect and block/allow remote images & tracking pixels
  const images = sanitizedBody.querySelectorAll('img');
  images.forEach((img) => {
    const src = (img.getAttribute('src') ?? '').trim();
    const srcset = (img.getAttribute('srcset') ?? '').trim();
    const alreadyBlocked =
      img.getAttribute('data-spacey-blocked-img') === '1' ||
      img.classList.contains('spacey-blocked-img');
    const isRemoteSrc = REMOTE_URL_REGEX.test(src);
    const hasRemoteSrcset = Boolean(srcset) && /https?:\/\/|\/\//i.test(srcset);

    if (isRemoteSrc || hasRemoteSrcset) {
      totalRemoteImageCount += 1;
      if (!allowRemoteImages) {
        blockedRemoteImageCount += 1;
        img.removeAttribute('src');
        img.removeAttribute('srcset');
        img.setAttribute('data-spacey-blocked-img', '1');
        img.classList.add('spacey-blocked-img');
        if (!img.getAttribute('alt')) {
          img.setAttribute('alt', '已拦截外链图片');
        }
      } else {
        img.removeAttribute('data-spacey-blocked-img');
        img.classList.remove('spacey-blocked-img');
        img.setAttribute('referrerpolicy', 'no-referrer');
        img.setAttribute('loading', 'lazy');
      }
    } else if (alreadyBlocked && !src) {
      totalRemoteImageCount += 1;
      if (!allowRemoteImages) {
        blockedRemoteImageCount += 1;
        img.setAttribute('data-spacey-blocked-img', '1');
        img.classList.add('spacey-blocked-img');
      }
    } else if (src && !SAFE_URI_REGEX.test(src)) {
      img.removeAttribute('src');
    }
  });

  // 3. Inspect legacy background attributes & inline CSS url(...)
  const allElements = sanitizedBody.querySelectorAll('*');
  allElements.forEach((el) => {
    const bgAttr = (el.getAttribute('background') ?? '').trim();
    if (bgAttr) {
      if (REMOTE_URL_REGEX.test(bgAttr)) {
        totalRemoteImageCount += 1;
        if (!allowRemoteImages) {
          blockedRemoteImageCount += 1;
          el.removeAttribute('background');
        }
      } else if (!SAFE_URI_REGEX.test(bgAttr)) {
        el.removeAttribute('background');
      }
    }

    const styleAttr = el.getAttribute('style');
    if (styleAttr) {
      let nextStyle = styleAttr
        .replace(/expression\s*\([^)]*\)/gi, '')
        .replace(/behavior\s*:[^;]+;?/gi, '')
        .replace(/-moz-binding\s*:[^;]+;?/gi, '')
        .replace(/@import[^;]+;?/gi, '');

      nextStyle = nextStyle.replace(CSS_URL_REGEX, (match, _quote, rawUrl: string) => {
        const candidate = rawUrl.trim();
        if (REMOTE_URL_REGEX.test(candidate)) {
          totalRemoteImageCount += 1;
          if (!allowRemoteImages) {
            blockedRemoteImageCount += 1;
            return 'none';
          }
          return match;
        }
        if (/^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(candidate)) {
          return match;
        }
        return 'none';
      });

      if (nextStyle.trim()) {
        el.setAttribute('style', nextStyle);
      } else {
        el.removeAttribute('style');
      }
    }
  });

  return {
    html: sanitizedBody.innerHTML,
    blockedRemoteImageCount,
    totalRemoteImageCount,
  };
}

export function plainTextToSafeHtml(plainText: string): string {
  if (!plainText || !plainText.trim()) {
    return '';
  }
  const escaped = plainText
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  return `<pre style="white-space:pre-wrap;font-family:inherit;margin:0;">${escaped}</pre>`;
}

export function extractVisibleTextFromHtml(html: string): string {
  if (!html) return '';
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[\u200b-\u200d\ufeff\u00a0]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function hasRenderableEmailBody(html: string): boolean {
  if (!html || !html.trim()) return false;
  if (extractVisibleTextFromHtml(html).length > 0) return true;
  return /<(?:img|hr)\b/i.test(html);
}

export function isImageOnlyBlockedBody(html: string, blockedRemoteImageCount: number): boolean {
  return blockedRemoteImageCount > 0 && extractVisibleTextFromHtml(html).length === 0;
}

export function buildSandboxedEmailSrcDoc(params: {
  sanitizedHtml: string;
  theme: 'light' | 'dark';
  allowRemoteImages: boolean;
}): string {
  const isDark = params.theme === 'dark';
  const bg = isDark ? '#1e2128' : '#ffffff';
  const fg = isDark ? '#f3f4f6' : '#141517';
  const muted = isDark ? '#9ca3af' : '#6d737e';
  const border = isDark ? '#2c313b' : '#dde0e6';
  const quoteBg = isDark ? '#16181d' : '#f6f7f9';
  const linkColor = isDark ? '#e5e7eb' : '#141517';

  const imgSrcPolicy = params.allowRemoteImages
    ? 'data: cid: https: http:'
    : 'data: cid:';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${imgSrcPolicy}; style-src 'unsafe-inline'; font-src data:;" />
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: ${bg};
      color: ${fg};
      font-family: "Plus Jakarta Sans", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
      font-size: 13.5px;
      line-height: 1.68;
      word-break: break-word;
      overflow-wrap: anywhere;
    }
    body { padding: 18px 20px; }
    a { color: ${linkColor}; text-decoration: underline; text-underline-offset: 3px; }
    p { margin: 0 0 12px 0; }
    p:last-child { margin-bottom: 0; }
    img { max-width: 100%; height: auto; border-radius: 8px; }
    img[data-spacey-blocked-img="1"] {
      display: inline-flex;
      align-items: center;
      padding: 4px 10px;
      margin: 4px 0;
      border: 1px dashed ${border};
      border-radius: 9999px;
      background: ${quoteBg};
      color: ${muted};
      font-size: 11px;
      min-height: 24px;
    }
    blockquote {
      margin: 12px 0;
      padding: 8px 14px;
      border-left: 2px solid ${border};
      background: ${quoteBg};
      color: ${muted};
      border-radius: 0 10px 10px 0;
    }
    pre, code {
      font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
    }
    pre {
      background: ${quoteBg};
      border: 1px solid ${border};
      border-radius: 10px;
      padding: 12px;
      overflow-x: auto;
    }
    table {
      max-width: 100%;
      border-collapse: collapse;
    }
    td, th {
      padding: 6px 8px;
      border-color: ${border};
    }
    hr {
      border: none;
      border-top: 1px solid ${border};
      margin: 16px 0;
    }
  </style>
</head>
<body>${params.sanitizedHtml}</body>
</html>`;
}
