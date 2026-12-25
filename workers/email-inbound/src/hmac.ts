export const PROTOCOL_VERSION = 'v1';
export const UNSIGNED_PAYLOAD_SENTINEL = 'UNSIGNED-PAYLOAD';

export const HEADERS = {
  version: 'X-SpaceY-Version',
  timestamp: 'X-SpaceY-Timestamp',
  nonce: 'X-SpaceY-Nonce',
  envelopeFrom: 'X-SpaceY-Envelope-From',
  envelopeTo: 'X-SpaceY-Envelope-To',
  rawSize: 'X-SpaceY-Raw-Size',
  bodySha256: 'X-SpaceY-Body-SHA256',
  signature: 'X-SpaceY-Signature',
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

const encoder = new TextEncoder();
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

export function stripSubaddress(normalizedEmail: string): string | null {
  const atIdx = normalizedEmail.lastIndexOf('@');
  if (atIdx <= 0) return null;
  const local = normalizedEmail.slice(0, atIdx);
  const domain = normalizedEmail.slice(atIdx + 1);
  const plusIdx = local.indexOf('+');
  if (plusIdx <= 0) return null;
  return `${local.slice(0, plusIdx)}@${domain}`;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export function generateNonceHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export async function sha256HexWeb(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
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

export async function signCanonicalHmac(secret: string, fields: SignatureFields): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const canonical = buildCanonicalString(fields);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(canonical));
  return bytesToHex(new Uint8Array(mac));
}

export async function buildSignedHeaders(params: {
  secret: string;
  method: string;
  pathname: string;
  envelopeFrom: string;
  envelopeTo: string;
  rawSize: number;
  bodySha256: string;
  timestampSec?: number;
  nonce?: string;
}): Promise<Record<string, string>> {
  const timestamp = String(params.timestampSec ?? Math.floor(Date.now() / 1000));
  const nonce = params.nonce ?? generateNonceHex(16);
  const rawSize = String(Math.max(0, Math.floor(params.rawSize)));

  const fields: SignatureFields = {
    method: params.method.toUpperCase(),
    pathname: params.pathname,
    timestamp,
    nonce,
    envelopeFrom: params.envelopeFrom,
    envelopeTo: params.envelopeTo,
    rawSize,
    bodySha256: params.bodySha256,
  };

  const signature = await signCanonicalHmac(params.secret, fields);

  return {
    [HEADERS.version]: PROTOCOL_VERSION,
    [HEADERS.timestamp]: timestamp,
    [HEADERS.nonce]: nonce,
    [HEADERS.envelopeFrom]: params.envelopeFrom,
    [HEADERS.envelopeTo]: params.envelopeTo,
    [HEADERS.rawSize]: rawSize,
    [HEADERS.bodySha256]: params.bodySha256,
    [HEADERS.signature]: signature,
  };
}
