import {
  buildSignedHeaders,
  normalizeEnvelopeAddress,
  UNSIGNED_PAYLOAD_SENTINEL,
} from './hmac.js';
import type { EmailMessageLike, ExecutionContextLike, WorkerEnv } from './types.js';
import { checkRecipientAllowed } from './whitelist.js';

export const REJECT_USER_UNKNOWN = '550 5.1.1 User unknown';
export const REJECT_MESSAGE_TOO_LARGE = '552 5.3.4 Message size exceeds fixed maximum message size';
export const DEFAULT_MAX_MESSAGE_BYTES = 26_214_400; // 25 MiB

export interface HandleEmailDeps {
  fetchFn?: typeof fetch;
  nowSecFn?: () => number;
}

export interface HandleEmailOutcome {
  action: 'accepted' | 'rejected';
  reason?: string;
  spoolerId?: string;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || raw.trim() === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  return fallback;
}

function parseMaxBytes(raw: string | undefined): number {
  if (!raw || raw.trim() === '') return DEFAULT_MAX_MESSAGE_BYTES;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_MESSAGE_BYTES;
}

/**
 * Core Cloudflare Email Routing handler.
 *
 * Strictly obeys Cloudflare Workers Free Tier 10ms CPU limit:
 * - Zero MIME parsing
 * - Envelope-only whitelist check with immediate edge `550 5.1.1 User unknown` rejection
 * - Streaming zero-buffer forwarding of `message.raw` (up to 25 MiB) with HMAC-SHA256 headers
 */
export async function handleInboundEmail(
  message: EmailMessageLike,
  env: WorkerEnv,
  _ctx?: ExecutionContextLike,
  deps?: HandleEmailDeps,
): Promise<HandleEmailOutcome> {
  if (!env.EDGE_INGEST_URL || !env.EDGE_HMAC_SECRET) {
    throw new Error('Worker misconfiguration: EDGE_INGEST_URL and EDGE_HMAC_SECRET are required');
  }

  const maxMessageBytes = parseMaxBytes(env.MAX_MESSAGE_BYTES);
  if (typeof message.rawSize === 'number' && message.rawSize > maxMessageBytes) {
    message.setReject(REJECT_MESSAGE_TOO_LARGE);
    return { action: 'rejected', reason: REJECT_MESSAGE_TOO_LARGE };
  }

  const envelopeFrom = normalizeEnvelopeAddress(message.from ?? '', true);
  const envelopeTo = normalizeEnvelopeAddress(message.to ?? '', false);
  if (envelopeFrom === null || envelopeTo === null) {
    message.setReject(REJECT_USER_UNKNOWN);
    return { action: 'rejected', reason: REJECT_USER_UNKNOWN };
  }

  const allowSubaddressing = parseBool(env.ALLOW_SUBADDRESSING, true);
  const fetchFn = deps?.fetchFn ?? fetch;

  // 1. Edge recipient whitelist check (prevents spam & backscatter at SMTP edge)
  const check = await checkRecipientAllowed({
    env,
    envelopeFrom,
    envelopeTo,
    allowSubaddressing,
    fetchFn,
    nowSecFn: deps?.nowSecFn,
  });

  if (!check.allowed) {
    message.setReject(REJECT_USER_UNKNOWN);
    return { action: 'rejected', reason: REJECT_USER_UNKNOWN };
  }

  // 2. Build HMAC-SHA256 anti-replay headers (UNSIGNED-PAYLOAD allows O(1) RAM streaming up to 25 MiB)
  const ingestUrl = new URL(env.EDGE_INGEST_URL);
  const signedHeaders = await buildSignedHeaders({
    secret: env.EDGE_HMAC_SECRET,
    method: 'POST',
    pathname: ingestUrl.pathname,
    envelopeFrom,
    envelopeTo,
    rawSize: message.rawSize ?? 0,
    bodySha256: UNSIGNED_PAYLOAD_SENTINEL,
    timestampSec: deps?.nowSecFn?.(),
  });

  // 3. Stream raw RFC822 bytes directly to VPS Edge Spooler without buffering
  const requestInit: RequestInit & { duplex?: 'half' } = {
    method: 'POST',
    headers: {
      'Content-Type': 'message/rfc822',
      ...signedHeaders,
    },
    body: message.raw,
    duplex: 'half',
  };

  const resp = await fetchFn(ingestUrl.toString(), requestInit);

  if (resp.status === 200) {
    let spoolerId: string | undefined;
    try {
      const data = (await resp.json()) as { id?: string };
      spoolerId = data.id;
    } catch {
      // 200 OK is sufficient
    }
    return { action: 'accepted', spoolerId };
  }

  if (resp.status === 404) {
    // Defense-in-depth: VPS authoritative whitelist rejected recipient
    message.setReject(REJECT_USER_UNKNOWN);
    return { action: 'rejected', reason: REJECT_USER_UNKNOWN };
  }

  if (resp.status === 413) {
    message.setReject(REJECT_MESSAGE_TOO_LARGE);
    return { action: 'rejected', reason: REJECT_MESSAGE_TOO_LARGE };
  }

  // Any 401/429/5xx error MUST throw instead of setReject("550"),
  // so Cloudflare Email Routing issues a 4xx temporary deferral and retries later.
  const errText = await resp.text().catch(() => '');
  throw new Error(`VPS Edge Spooler transient error (HTTP ${resp.status}): ${errText.slice(0, 200)}`);
}

export default {
  async email(
    message: EmailMessageLike,
    env: WorkerEnv,
    ctx: ExecutionContextLike,
  ): Promise<void> {
    await handleInboundEmail(message, env, ctx);
  },
};
