import { buildSignedHeaders, sha256HexWeb, stripSubaddress } from './hmac.js';
import type { KvNamespaceLike, WorkerEnv } from './types.js';

export type WhitelistMode = 'auto' | 'local' | 'remote';

export interface WhitelistCheckResult {
  allowed: boolean;
  source: 'kv' | 'env' | 'remote';
  matchedRecipient: string | null;
}

const KV_PREFIX = 'rcpt:';

function parseStaticAllowedSet(raw: string | undefined): Set<string> {
  const set = new Set<string>();
  if (!raw || raw.trim() === '') return set;
  for (const part of raw.split(',')) {
    const cleaned = part.trim().toLowerCase();
    if (cleaned) set.add(cleaned);
  }
  return set;
}

function interpretKvValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '1' || trimmed === 'true' || trimmed === 'active' || trimmed === 'suspended_archive') {
    return true;
  }
  if (trimmed === '0' || trimmed === 'false' || trimmed === 'suspended_reject') {
    return false;
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { status?: string };
      return parsed.status === 'active' || parsed.status === 'suspended_archive';
    } catch {
      return false;
    }
  }
  return false;
}

async function checkKvWhitelist(
  kv: KvNamespaceLike,
  normalizedTo: string,
  allowSubaddressing: boolean,
): Promise<{ matched: boolean; allowed: boolean; matchedRecipient: string | null }> {
  const exactVal = await kv.get(`${KV_PREFIX}${normalizedTo}`);
  if (exactVal !== null) {
    return {
      matched: true,
      allowed: interpretKvValue(exactVal),
      matchedRecipient: normalizedTo,
    };
  }

  if (allowSubaddressing) {
    const base = stripSubaddress(normalizedTo);
    if (base) {
      const baseVal = await kv.get(`${KV_PREFIX}${base}`);
      if (baseVal !== null) {
        return {
          matched: true,
          allowed: interpretKvValue(baseVal),
          matchedRecipient: base,
        };
      }
    }
  }

  return { matched: false, allowed: false, matchedRecipient: null };
}

function checkStaticWhitelist(
  staticSet: Set<string>,
  normalizedTo: string,
  allowSubaddressing: boolean,
): { allowed: boolean; matchedRecipient: string | null } {
  if (staticSet.has(normalizedTo)) {
    return { allowed: true, matchedRecipient: normalizedTo };
  }
  if (allowSubaddressing) {
    const base = stripSubaddress(normalizedTo);
    if (base && staticSet.has(base)) {
      return { allowed: true, matchedRecipient: base };
    }
  }
  return { allowed: false, matchedRecipient: null };
}

export function resolveCheckUrl(ingestUrl: string): URL {
  const url = new URL(ingestUrl);
  const trimmedPath = url.pathname.replace(/\/+$/, '');
  if (trimmedPath.endsWith('/email')) {
    url.pathname = trimmedPath.slice(0, -'/email'.length) + '/check';
  } else {
    url.pathname = `${trimmedPath || '/ingest'}/check`;
  }
  url.search = '';
  return url;
}

export async function checkRecipientAllowed(params: {
  env: WorkerEnv;
  envelopeFrom: string;
  envelopeTo: string;
  allowSubaddressing: boolean;
  fetchFn?: typeof fetch;
  nowSecFn?: () => number;
}): Promise<WhitelistCheckResult> {
  const modeRaw = (params.env.WHITELIST_MODE ?? 'auto').trim().toLowerCase();
  const mode: WhitelistMode =
    modeRaw === 'local' || modeRaw === 'remote' || modeRaw === 'auto' ? modeRaw : 'auto';

  const hasKv = Boolean(params.env.RECIPIENT_WHITELIST_KV);
  const staticSet = parseStaticAllowedSet(params.env.ALLOWED_RECIPIENTS);
  const hasStatic = staticSet.size > 0;

  if (mode === 'local' || (mode === 'auto' && (hasKv || hasStatic))) {
    // 1. Check KV first (authoritative edge cache)
    if (params.env.RECIPIENT_WHITELIST_KV) {
      const kvRes = await checkKvWhitelist(
        params.env.RECIPIENT_WHITELIST_KV,
        params.envelopeTo,
        params.allowSubaddressing,
      );
      if (kvRes.matched) {
        return {
          allowed: kvRes.allowed,
          source: 'kv',
          matchedRecipient: kvRes.matchedRecipient,
        };
      }
    }

    // 2. Check static env allowlist (useful in MVP or as emergency fallback entries)
    if (hasStatic) {
      const staticRes = checkStaticWhitelist(
        staticSet,
        params.envelopeTo,
        params.allowSubaddressing,
      );
      if (staticRes.allowed) {
        return {
          allowed: true,
          source: 'env',
          matchedRecipient: staticRes.matchedRecipient,
        };
      }
    }

    return {
      allowed: false,
      source: hasKv ? 'kv' : 'env',
      matchedRecipient: null,
    };
  }

  // Remote preflight check against VPS Edge Spooler `/ingest/check`
  // Only ~100 bytes payload; prevents streaming 25 MiB of spam before rejecting with 550.
  const fetchFn = params.fetchFn ?? fetch;
  const checkUrl = resolveCheckUrl(params.env.EDGE_INGEST_URL);
  const body = JSON.stringify({
    from: params.envelopeFrom,
    to: params.envelopeTo,
  });
  const bodySha256 = await sha256HexWeb(body);
  const signedHeaders = await buildSignedHeaders({
    secret: params.env.EDGE_HMAC_SECRET,
    method: 'POST',
    pathname: checkUrl.pathname,
    envelopeFrom: params.envelopeFrom,
    envelopeTo: params.envelopeTo,
    rawSize: body.length,
    bodySha256,
    timestampSec: params.nowSecFn?.(),
  });

  const resp = await fetchFn(checkUrl.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...signedHeaders,
    },
    body,
  });

  if (resp.status === 200) {
    let matchedRecipient: string | null = params.envelopeTo;
    try {
      const data = (await resp.json()) as { allowed?: boolean; matchedRecipient?: string };
      if (data.allowed === false) {
        return { allowed: false, source: 'remote', matchedRecipient: null };
      }
      if (typeof data.matchedRecipient === 'string') {
        matchedRecipient = data.matchedRecipient;
      }
    } catch {
      // 200 OK is authoritative even if body is empty
    }
    return { allowed: true, source: 'remote', matchedRecipient };
  }

  if (resp.status === 404) {
    return { allowed: false, source: 'remote', matchedRecipient: null };
  }

  // 401/429/5xx: Do NOT call setReject("550")! Throw so Cloudflare defers temporarily (4xx).
  throw new Error(`VPS whitelist check transient failure (HTTP ${resp.status})`);
}
