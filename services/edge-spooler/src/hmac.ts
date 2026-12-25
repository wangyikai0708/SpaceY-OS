import crypto from 'node:crypto';

export const PROTOCOL_VERSION = 'v1';
export const UNSIGNED_PAYLOAD_SENTINEL = 'UNSIGNED-PAYLOAD';

export const HEADERS = {
  version: 'x-spacey-version',
  timestamp: 'x-spacey-timestamp',
  nonce: 'x-spacey-nonce',
  envelopeFrom: 'x-spacey-envelope-from',
  envelopeTo: 'x-spacey-envelope-to',
  rawSize: 'x-spacey-raw-size',
  bodySha256: 'x-spacey-body-sha256',
  signature: 'x-spacey-signature',
} as const;

export interface SignatureFields {
  method: string;
  pathname: string;
  timestamp: string;
  nonce: string;
  envelopeFrom: string;
  envelopeTo: string;
  rawSize: string;
  bodySha256: string;
}

export type VerifyFailureCode =
  | 'INVALID_VERSION'
  | 'MISSING_HEADERS'
  | 'INVALID_TIMESTAMP'
  | 'TIMESTAMP_OUT_OF_WINDOW'
  | 'INVALID_NONCE'
  | 'INVALID_ENVELOPE'
  | 'INVALID_RAW_SIZE'
  | 'UNSIGNED_PAYLOAD_NOT_ALLOWED'
  | 'INVALID_BODY_HASH_HEADER'
  | 'INVALID_SIGNATURE'
  | 'REPLAY_DETECTED';

export interface VerifySuccess {
  ok: true;
  fields: SignatureFields;
  timestampSec: number;
  rawSizeBytes: number;
  isUnsignedPayload: boolean;
}

export interface VerifyFailure {
  ok: false;
  code: VerifyFailureCode;
  message: string;
}

export type VerifyResult = VerifySuccess | VerifyFailure;

const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const EMAIL_BASIC_RE = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;

export function normalizeEnvelopeAddress(raw: string, allowEmpty: boolean): string | null {
  if (/[\r\n\0]/.test(raw)) {
    return null;
  }
  let trimmed = raw.trim();
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed === '') {
    return allowEmpty ? '' : null;
  }
  if (trimmed.length > 320) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (!EMAIL_BASIC_RE.test(lower)) {
    return null;
  }
  return lower;
}

/**
 * Strips RFC 5233 `+tag` subaddressing from local part, e.g. `hi+github@skotor.com` -> `hi@skotor.com`.
 * Returns null if the address has no subaddress tag.
 */
export function stripSubaddress(normalizedEmail: string): string | null {
  const atIdx = normalizedEmail.lastIndexOf('@');
  if (atIdx <= 0) return null;
  const local = normalizedEmail.slice(0, atIdx);
  const domain = normalizedEmail.slice(atIdx + 1);
  const plusIdx = local.indexOf('+');
  if (plusIdx <= 0) return null;
  return `${local.slice(0, plusIdx)}@${domain}`;
}

export function buildCanonicalString(fields: SignatureFields): string {
  return [
    PROTOCOL_VERSION,
    fields.method.toUpperCase(),
    fields.pathname,
    fields.timestamp,
    fields.nonce,
    fields.envelopeFrom,
    fields.envelopeTo,
    fields.rawSize,
    fields.bodySha256,
  ].join('\n');
}

export function computeHmacSignature(secret: string, fields: SignatureFields): string {
  const canonical = buildCanonicalString(fields);
  return crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length % 2 !== 0) {
    return false;
  }
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) {
    return false;
  }
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Compare against self to keep branch work symmetrical while returning false
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export interface VerifyOptions {
  method: string;
  pathname: string;
  headers: Record<string, string | string[] | undefined>;
  secrets: string[];
  maxSkewSeconds: number;
  allowUnsignedPayload: boolean;
  nowSeconds?: number;
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  key: string,
): string | undefined {
  const value = headers[key];
  if (Array.isArray(value)) return value[0];
  return value;
}

export function verifySignedRequestHeaders(opts: VerifyOptions): VerifyResult {
  const version = getHeader(opts.headers, HEADERS.version)?.trim();
  if (version !== PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'INVALID_VERSION',
      message: `Unsupported or missing ${HEADERS.version}`,
    };
  }

  const timestamp = getHeader(opts.headers, HEADERS.timestamp)?.trim();
  const nonce = getHeader(opts.headers, HEADERS.nonce)?.trim();
  const rawFrom = getHeader(opts.headers, HEADERS.envelopeFrom);
  const rawTo = getHeader(opts.headers, HEADERS.envelopeTo);
  const rawSize = getHeader(opts.headers, HEADERS.rawSize)?.trim() ?? '0';
  const bodySha256 = getHeader(opts.headers, HEADERS.bodySha256)?.trim();
  const signature = getHeader(opts.headers, HEADERS.signature)?.trim().toLowerCase();

  if (!timestamp || !nonce || rawFrom === undefined || rawTo === undefined || !bodySha256 || !signature) {
    return {
      ok: false,
      code: 'MISSING_HEADERS',
      message: 'Required SpaceY authentication headers are missing',
    };
  }

  if (!/^\d+$/.test(timestamp)) {
    return { ok: false, code: 'INVALID_TIMESTAMP', message: 'Timestamp must be unix epoch seconds' };
  }
  const timestampSec = Number(timestamp);
  const nowSec = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(timestampSec) || Math.abs(nowSec - timestampSec) > opts.maxSkewSeconds) {
    return {
      ok: false,
      code: 'TIMESTAMP_OUT_OF_WINDOW',
      message: `Request timestamp outside allowed ±${opts.maxSkewSeconds}s window`,
    };
  }

  if (!NONCE_RE.test(nonce)) {
    return {
      ok: false,
      code: 'INVALID_NONCE',
      message: 'Nonce must be 16-64 URL-safe ASCII characters',
    };
  }

  const envelopeFrom = normalizeEnvelopeAddress(rawFrom, true);
  const envelopeTo = normalizeEnvelopeAddress(rawTo, false);
  if (envelopeFrom === null || envelopeTo === null) {
    return {
      ok: false,
      code: 'INVALID_ENVELOPE',
      message: 'Invalid envelope From or To address',
    };
  }

  if (!/^\d+$/.test(rawSize)) {
    return { ok: false, code: 'INVALID_RAW_SIZE', message: 'X-SpaceY-Raw-Size must be a non-negative integer' };
  }
  const rawSizeBytes = Number(rawSize);
  if (!Number.isSafeInteger(rawSizeBytes) || rawSizeBytes < 0) {
    return { ok: false, code: 'INVALID_RAW_SIZE', message: 'X-SpaceY-Raw-Size is out of range' };
  }

  const isUnsignedPayload = bodySha256 === UNSIGNED_PAYLOAD_SENTINEL;
  if (isUnsignedPayload) {
    if (!opts.allowUnsignedPayload) {
      return {
        ok: false,
        code: 'UNSIGNED_PAYLOAD_NOT_ALLOWED',
        message: 'UNSIGNED-PAYLOAD is not permitted on this endpoint',
      };
    }
  } else if (!SHA256_HEX_RE.test(bodySha256)) {
    return {
      ok: false,
      code: 'INVALID_BODY_HASH_HEADER',
      message: 'X-SpaceY-Body-SHA256 must be a 64-char lowercase hex digest or UNSIGNED-PAYLOAD',
    };
  }

  const fields: SignatureFields = {
    method: opts.method.toUpperCase(),
    pathname: opts.pathname,
    timestamp,
    nonce,
    envelopeFrom,
    envelopeTo,
    rawSize,
    bodySha256,
  };

  let matched = false;
  for (const secret of opts.secrets) {
    if (!secret) continue;
    const expected = computeHmacSignature(secret, fields);
    if (timingSafeHexEqual(signature, expected)) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      message: 'HMAC-SHA256 signature verification failed',
    };
  }

  return {
    ok: true,
    fields,
    timestampSec,
    rawSizeBytes,
    isUnsignedPayload,
  };
}
