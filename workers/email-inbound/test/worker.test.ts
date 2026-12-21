import assert from 'node:assert/strict';
import test from 'node:test';
import { HEADERS, UNSIGNED_PAYLOAD_SENTINEL } from '../src/hmac.js';
import {
  handleInboundEmail,
  REJECT_MESSAGE_TOO_LARGE,
  REJECT_USER_UNKNOWN,
} from '../src/index.js';
import type { EmailMessageLike, KvNamespaceLike, WorkerEnv } from '../src/types.js';

const SECRET = 'a'.repeat(64);

function makeMessage(
  from: string,
  to: string,
  body = 'Subject: Test\r\n\r\nHello\r\n',
  rawSizeOverride?: number,
): { msg: EmailMessageLike; rejected: () => string | null } {
  const bytes = new TextEncoder().encode(body);
  let reason: string | null = null;
  const raw = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return {
    msg: {
      from,
      to,
      raw,
      rawSize: rawSizeOverride ?? bytes.byteLength,
      setReject(r: string) {
        reason = r;
      },
    },
    rejected: () => reason,
  };
}

test('rejects unknown recipient at edge with 550 5.1.1 User unknown without calling upstream', async () => {
  let fetchCalled = false;
  const mockFetch: typeof fetch = async () => {
    fetchCalled = true;
    return new Response('{}', { status: 200 });
  };

  const env: WorkerEnv = {
    EDGE_INGEST_URL: 'https://ingest.skotor.com:8443/ingest',
    EDGE_HMAC_SECRET: SECRET,
    ALLOWED_RECIPIENTS: 'hi@skotor.com,ops@skotor.com',
    WHITELIST_MODE: 'local',
  };

  const { msg, rejected } = makeMessage('spam@bad.example', 'ghost@skotor.com');
  const outcome = await handleInboundEmail(msg, env, undefined, { fetchFn: mockFetch });

  assert.equal(outcome.action, 'rejected');
  assert.equal(rejected(), REJECT_USER_UNKNOWN);
  assert.equal(fetchCalled, false);
});

test('rejects oversized (>25 MiB) message at edge with 552 5.3.4 without calling upstream', async () => {
  let fetchCalled = false;
  const mockFetch: typeof fetch = async () => {
    fetchCalled = true;
    return new Response('{}', { status: 200 });
  };

  const env: WorkerEnv = {
    EDGE_INGEST_URL: 'https://ingest.skotor.com:8443/ingest',
    EDGE_HMAC_SECRET: SECRET,
    ALLOWED_RECIPIENTS: 'hi@skotor.com',
  };

  const { msg, rejected } = makeMessage('big@ext.com', 'hi@skotor.com', 'x', 26_214_401);
  const outcome = await handleInboundEmail(msg, env, undefined, { fetchFn: mockFetch });

  assert.equal(outcome.action, 'rejected');
  assert.equal(rejected(), REJECT_MESSAGE_TOO_LARGE);
  assert.equal(fetchCalled, false);
});

test('allows KV active & subaddressing (+tag), rejects suspended_reject, and attaches valid HMAC headers', async () => {
  const captured: Array<{ url: string; headers: Record<string, string> }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    captured.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return new Response(JSON.stringify({ ok: true, id: 'msg-123' }), { status: 200 });
  };

  const store = new Map<string, string>([
    ['rcpt:hi@skotor.com', JSON.stringify({ status: 'active' })],
    ['rcpt:closed@skotor.com', JSON.stringify({ status: 'suspended_reject' })],
  ]);
  const kv: KvNamespaceLike = {
    async get(key: string) {
      return store.get(key) ?? null;
    },
  };

  const env: WorkerEnv = {
    EDGE_INGEST_URL: 'https://ingest.skotor.com:8443/ingest',
    EDGE_HMAC_SECRET: SECRET,
    RECIPIENT_WHITELIST_KV: kv,
    WHITELIST_MODE: 'auto',
  };

  // Subaddressing allowed
  const okMail = makeMessage('alice@gmail.com', 'Hi+Alerts@Skotor.com');
  const okOutcome = await handleInboundEmail(okMail.msg, env, undefined, {
    fetchFn: mockFetch,
    nowSecFn: () => 1_766_368_800,
  });
  assert.equal(okOutcome.action, 'accepted');
  assert.equal(okOutcome.spoolerId, 'msg-123');
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.url, 'https://ingest.skotor.com:8443/ingest');
  assert.equal(captured[0]!.headers[HEADERS.version], 'v1');
  assert.equal(captured[0]!.headers[HEADERS.timestamp], '1766368800');
  assert.equal(captured[0]!.headers[HEADERS.envelopeFrom], 'alice@gmail.com');
  assert.equal(captured[0]!.headers[HEADERS.envelopeTo], 'hi+alerts@skotor.com');
  assert.equal(captured[0]!.headers[HEADERS.bodySha256], UNSIGNED_PAYLOAD_SENTINEL);
  assert.match(captured[0]!.headers[HEADERS.signature]!, /^[0-9a-f]{64}$/);

  // Suspended reject blocked at edge
  const closedMail = makeMessage('alice@gmail.com', 'closed@skotor.com');
  const closedOutcome = await handleInboundEmail(closedMail.msg, env, undefined, {
    fetchFn: mockFetch,
  });
  assert.equal(closedOutcome.action, 'rejected');
  assert.equal(closedMail.rejected(), REJECT_USER_UNKNOWN);
  assert.equal(captured.length, 1);
});

test('throws (4xx deferral) instead of setReject(550) when VPS Edge Spooler returns 503', async () => {
  const mockFetch: typeof fetch = async () => new Response('Service Unavailable', { status: 503 });

  const env: WorkerEnv = {
    EDGE_INGEST_URL: 'https://ingest.skotor.com:8443/ingest',
    EDGE_HMAC_SECRET: SECRET,
    ALLOWED_RECIPIENTS: 'hi@skotor.com',
  };

  const { msg, rejected } = makeMessage('alice@gmail.com', 'hi@skotor.com');
  await assert.rejects(
    () => handleInboundEmail(msg, env, undefined, { fetchFn: mockFetch }),
    /transient error \(HTTP 503\)/,
  );
  // Crucial: must NOT permanently bounce with 550!
  assert.equal(rejected(), null);
});
