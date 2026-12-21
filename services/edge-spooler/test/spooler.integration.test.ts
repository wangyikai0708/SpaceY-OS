import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { EdgeSpoolerConfig } from '../src/config.js';
import {
  computeHmacSignature,
  HEADERS,
  PROTOCOL_VERSION,
  sha256Hex,
  UNSIGNED_PAYLOAD_SENTINEL,
} from '../src/hmac.js';
import { createLogger } from '../src/logger.js';
import { EdgeSpoolerApp } from '../src/server.js';
import { MockSmtpServer } from './mock-smtp.js';

const HMAC_SECRET = '1'.repeat(64);
const ADMIN_TOKEN = '2'.repeat(64);
const WEBHOOK_SECRET = '3'.repeat(64);

function makeTestConfig(dir: string, smtpPort: number, overrides: Partial<EdgeSpoolerConfig> = {}): EdgeSpoolerConfig {
  return {
    ingestHost: '127.0.0.1',
    ingestPort: 0,
    adminHost: '127.0.0.1',
    adminPort: 0,
    hmacSecret: HMAC_SECRET,
    hmacMaxSkewSeconds: 300,
    allowUnsignedPayload: true,
    adminApiToken: ADMIN_TOKEN,
    spoolDataDir: dir,
    maxMessageBytes: 26_214_400,
    allowSubaddressing: true,
    bootstrapRecipients: ['hi@skotor.com'],
    rateLimitPerIpRpm: 120,
    rateLimitGlobalRpm: 600,
    smtpHost: '127.0.0.1',
    smtpPort,
    smtpHeloDomain: 'ingest.skotor.com',
    smtpStartTls: 'off',
    smtpTlsRejectUnauthorized: true,
    smtpConnectTimeoutMs: 1500,
    smtpCommandTimeoutMs: 3000,
    deliveryPollIntervalMs: 60_000, // driven manually via processDueOnce/notify for deterministic tests
    deliveryConcurrency: 2,
    retryBackoffSeconds: [30, 120, 600, 1800],
    queueMaxAgeSeconds: 259_200, // 72h
    deliveredRetentionSeconds: 604_800,
    alertBacklogThresholdSeconds: 900, // 15m
    alertCheckIntervalMs: 60_000,
    alertCooldownSeconds: 1800,
    logLevel: 'error',
    ...overrides,
  };
}

function buildSignedRequestHeaders(params: {
  pathname: string;
  from: string;
  to: string;
  rawSize: number;
  bodySha256: string;
  timestampSec: number;
  nonce?: string;
  secret?: string;
}): Record<string, string> {
  const nonce = params.nonce ?? crypto.randomBytes(16).toString('hex');
  const fields = {
    method: 'POST',
    pathname: params.pathname,
    timestamp: String(params.timestampSec),
    nonce,
    envelopeFrom: params.from,
    envelopeTo: params.to,
    rawSize: String(params.rawSize),
    bodySha256: params.bodySha256,
  };
  const signature = computeHmacSignature(params.secret ?? HMAC_SECRET, fields);
  return {
    [HEADERS.version]: PROTOCOL_VERSION,
    [HEADERS.timestamp]: fields.timestamp,
    [HEADERS.nonce]: fields.nonce,
    [HEADERS.envelopeFrom]: fields.envelopeFrom,
    [HEADERS.envelopeTo]: fields.envelopeTo,
    [HEADERS.rawSize]: fields.rawSize,
    [HEADERS.bodySha256]: fields.bodySha256,
    [HEADERS.signature]: signature,
  };
}

async function getUnusedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test('HTTP ingest enforces HMAC, anti-replay, whitelist 550, size limit 413, and rate limit 429', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spacey-spooler-int-'));
  const smtp = new MockSmtpServer();
  const smtpPort = await smtp.start();
  let nowSec = 1_766_368_800;

  const app = new EdgeSpoolerApp({
    config: makeTestConfig(dir, smtpPort, {
      maxMessageBytes: 1024,
      rateLimitPerIpRpm: 10,
      rateLimitGlobalRpm: 50,
    }),
    logger: createLogger('error', true),
    nowSecFn: () => nowSec,
    enableJitter: false,
  });

  const { ingestPort, adminPort } = await app.start();
  const ingestBase = `http://127.0.0.1:${ingestPort}`;
  const adminBase = `http://127.0.0.1:${adminPort}`;

  try {
    // 1. Health check works
    const health = await fetch(`${ingestBase}/healthz`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { status: string; sqlite: boolean };
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.sqlite, true);

    // 2. Invalid signature -> 401
    const rawBody = 'From: a@ext.com\r\nTo: hi@skotor.com\r\nSubject: Hi\r\n\r\nHello\r\n';
    const badSigHeaders = buildSignedRequestHeaders({
      pathname: '/ingest',
      from: 'a@ext.com',
      to: 'hi@skotor.com',
      rawSize: Buffer.byteLength(rawBody),
      bodySha256: UNSIGNED_PAYLOAD_SENTINEL,
      timestampSec: nowSec,
      secret: 'f'.repeat(64),
    });
    const badRes = await fetch(`${ingestBase}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822', ...badSigHeaders },
      body: rawBody,
    });
    assert.equal(badRes.status, 401);

    // 3. Unknown recipient -> 404 with 550 5.1.1 User unknown
    const unknownHeaders = buildSignedRequestHeaders({
      pathname: '/ingest',
      from: 'spam@ext.com',
      to: 'unknown@skotor.com',
      rawSize: Buffer.byteLength(rawBody),
      bodySha256: UNSIGNED_PAYLOAD_SENTINEL,
      timestampSec: nowSec,
    });
    const unknownRes = await fetch(`${ingestBase}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822', ...unknownHeaders },
      body: rawBody,
    });
    assert.equal(unknownRes.status, 404);
    const unknownJson = (await unknownRes.json()) as { error: { code: string; smtpCode: string } };
    assert.equal(unknownJson.error.code, 'RECIPIENT_UNKNOWN');
    assert.equal(unknownJson.error.smtpCode, '550 5.1.1 User unknown');

    // 4. Valid ingest with explicit SHA-256 -> 200 OK
    const fixedNonce = 'replaytestnonce1234567890abcdef';
    const okHeaders = buildSignedRequestHeaders({
      pathname: '/ingest',
      from: 'sender@ext.com',
      to: 'hi+github@skotor.com',
      rawSize: Buffer.byteLength(rawBody),
      bodySha256: sha256Hex(rawBody),
      timestampSec: nowSec,
      nonce: fixedNonce,
    });
    const okRes = await fetch(`${ingestBase}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822', ...okHeaders },
      body: rawBody,
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { ok: boolean; id: string };
    assert.equal(okJson.ok, true);
    assert.ok(okJson.id);

    // 5. Exact same nonce replayed -> 401 REPLAY_DETECTED
    const replayRes = await fetch(`${ingestBase}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822', ...okHeaders },
      body: rawBody,
    });
    assert.equal(replayRes.status, 401);
    const replayJson = (await replayRes.json()) as { error: { code: string } };
    assert.equal(replayJson.error.code, 'REPLAY_DETECTED');

    // 6. Oversized message -> 413 MESSAGE_TOO_LARGE and no leaked blob
    const bigBody = 'X'.repeat(2048);
    const bigHeaders = buildSignedRequestHeaders({
      pathname: '/ingest',
      from: 'sender@ext.com',
      to: 'hi@skotor.com',
      rawSize: 2048,
      bodySha256: UNSIGNED_PAYLOAD_SENTINEL,
      timestampSec: nowSec,
    });
    const bigRes = await fetch(`${ingestBase}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822', ...bigHeaders },
      body: bigBody,
    });
    assert.equal(bigRes.status, 413);

    // 7. Admin API auth & whitelist CRUD
    const unauthAdmin = await fetch(`${adminBase}/api/v1/whitelist`);
    assert.equal(unauthAdmin.status, 401);

    const addRcpt = await fetch(`${adminBase}/api/v1/whitelist/entries`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        entries: [
          { address: 'sales@brandb.com', status: 'active' },
          { address: 'blocked@brandb.com', status: 'suspended_reject' },
        ],
      }),
    });
    assert.equal(addRcpt.status, 200);

    // Verify /ingest/check accepts active and rejects suspended_reject
    const checkBody = JSON.stringify({ from: 'x@y.com', to: 'sales@brandb.com' });
    const checkHeaders = buildSignedRequestHeaders({
      pathname: '/ingest/check',
      from: 'x@y.com',
      to: 'sales@brandb.com',
      rawSize: checkBody.length,
      bodySha256: sha256Hex(checkBody),
      timestampSec: nowSec,
    });
    const checkOk = await fetch(`${ingestBase}/ingest/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...checkHeaders },
      body: checkBody,
    });
    assert.equal(checkOk.status, 200);

    const blockedBody = JSON.stringify({ from: 'x@y.com', to: 'blocked@brandb.com' });
    const blockedHeaders = buildSignedRequestHeaders({
      pathname: '/ingest/check',
      from: 'x@y.com',
      to: 'blocked@brandb.com',
      rawSize: blockedBody.length,
      bodySha256: sha256Hex(blockedBody),
      timestampSec: nowSec,
    });
    const checkBlocked = await fetch(`${ingestBase}/ingest/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...blockedHeaders },
      body: blockedBody,
    });
    assert.equal(checkBlocked.status, 404);

    // 8. Exhaust per-IP rate limit (10 rpm) -> 429
    let hit429 = false;
    for (let i = 0; i < 12; i += 1) {
      const h = buildSignedRequestHeaders({
        pathname: '/ingest/check',
        from: 'x@y.com',
        to: 'sales@brandb.com',
        rawSize: checkBody.length,
        bodySha256: sha256Hex(checkBody),
        timestampSec: nowSec,
      });
      const r = await fetch(`${ingestBase}/ingest/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...h },
        body: checkBody,
      });
      if (r.status === 429) {
        hit429 = true;
        assert.ok(Number(r.headers.get('retry-after')) >= 1);
        break;
      }
    }
    assert.equal(hit429, true);
  } finally {
    await app.stop();
    await smtp.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Outage simulation: exponential backoff (30s->2m->10m->30m), 15m backlog alert, and auto recovery drain', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spacey-spooler-outage-'));
  // Reserve a port that is currently CLOSED to simulate Raspberry Pi offline
  const smtpPort = await getUnusedPort();
  let nowSec = 1_766_370_000;

  const receivedAlerts: Array<{ body: Record<string, unknown>; sig: string | null }> = [];
  const mockFetch: typeof fetch = async (_input, init) => {
    const raw = String(init?.body ?? '{}');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    receivedAlerts.push({
      body: JSON.parse(raw) as Record<string, unknown>,
      sig: headers['X-SpaceY-Alert-Signature'] ?? null,
    });
    return new Response('ok', { status: 200 });
  };

  const app = new EdgeSpoolerApp({
    config: makeTestConfig(dir, smtpPort, {
      alertWebhookUrl: 'https://alerts.example.com/hook',
      alertWebhookSecret: WEBHOOK_SECRET,
    }),
    logger: createLogger('error', true),
    fetchFn: mockFetch,
    nowSecFn: () => nowSec,
    enableJitter: false,
  });

  const { ingestPort } = await app.start();
  const ingestBase = `http://127.0.0.1:${ingestPort}`;
  const smtp = new MockSmtpServer();

  try {
    // Enqueue 3 emails while Pi5 SMTP 2525 is offline
    const ids: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const body = `From: ext${i}@gmail.com\r\nTo: hi@skotor.com\r\nSubject: Offline #${i}\r\n\r\nBody ${i}\r\n`;
      const headers = buildSignedRequestHeaders({
        pathname: '/ingest',
        from: `ext${i}@gmail.com`,
        to: 'hi@skotor.com',
        rawSize: Buffer.byteLength(body),
        bodySha256: UNSIGNED_PAYLOAD_SENTINEL,
        timestampSec: nowSec,
      });
      const res = await fetch(`${ingestBase}/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'message/rfc822', ...headers },
        body,
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as { id: string };
      ids.push(json.id);
    }

    // Drive first wave of failures until all 3 messages finish attempt #1
    await app.worker.drainDue();

    // Verify 1st backoff = 30s
    const firstMsgAfter1 = app.storage.getMessage(ids[0]!)!;
    assert.equal(firstMsgAfter1.status, 'retry');
    assert.equal(firstMsgAfter1.attemptCount, 1);
    assert.equal(firstMsgAfter1.nextAttemptAt, nowSec + 30);

    // Advance 30s -> 2nd failure -> backoff = 120s (2m)
    nowSec += 30;
    await app.worker.drainDue();
    const firstMsgAfter2 = app.storage.getMessage(ids[0]!)!;
    assert.equal(firstMsgAfter2.attemptCount, 2);
    assert.equal(firstMsgAfter2.nextAttemptAt, nowSec + 120);

    // Advance 120s -> 3rd failure -> backoff = 600s (10m)
    nowSec += 120;
    await app.worker.drainDue();
    const firstMsgAfter3 = app.storage.getMessage(ids[0]!)!;
    assert.equal(firstMsgAfter3.attemptCount, 3);
    assert.equal(firstMsgAfter3.nextAttemptAt, nowSec + 600);

    // Advance 600s -> 4th failure -> backoff = 1800s (30m)
    nowSec += 600;
    await app.worker.drainDue();
    const firstMsgAfter4 = app.storage.getMessage(ids[0]!)!;
    assert.equal(firstMsgAfter4.attemptCount, 4);
    assert.equal(firstMsgAfter4.nextAttemptAt, nowSec + 1800);

    // At T+750s (< 900s), backlog alert should NOT fire yet
    const preAlert = await app.alerter.evaluateOnce();
    assert.equal(preAlert.state, 'ok');
    assert.equal(receivedAlerts.length, 0);

    // Advance to T+950s (> 15 minutes) -> backlog alert FIRES with HMAC signature
    nowSec += 200;
    const fireAlert = await app.alerter.evaluateOnce();
    assert.equal(fireAlert.state, 'firing');
    assert.equal(fireAlert.sent, true);
    assert.equal(receivedAlerts.length, 1);
    assert.equal(receivedAlerts[0]!.body.event, 'spooler.backlog.firing');
    assert.ok(receivedAlerts[0]!.sig?.startsWith('sha256='));

    // Re-evaluating within cooldown must NOT resend
    nowSec += 60;
    const coolAlert = await app.alerter.evaluateOnce();
    assert.equal(coolAlert.state, 'firing');
    assert.equal(coolAlert.sent, false);
    assert.equal(receivedAlerts.length, 1);

    // Now simulate Raspberry Pi coming BACK ONLINE on the exact SMTP port!
    await smtp.start(smtpPort);

    // Advance until next attempt is due (1800s from 4th failure; we already advanced 260s)
    nowSec += 1600;
    await app.worker.drainDue();

    // All 3 messages must be delivered to Stalwart mock and blobs cleaned up
    assert.equal(smtp.received.length, 3);
    for (const id of ids) {
      const m = app.storage.getMessage(id)!;
      assert.equal(m.status, 'delivered');
      assert.equal(fs.existsSync(m.blobPath), false);
    }

    // Alert should transition to RESOLVED and notify webhook
    const resolvedAlert = await app.alerter.evaluateOnce();
    assert.equal(resolvedAlert.state, 'resolved');
    assert.equal(resolvedAlert.sent, true);
    assert.equal(receivedAlerts.length, 2);
    assert.equal(receivedAlerts[1]!.body.event, 'spooler.backlog.resolved');
  } finally {
    await app.stop();
    await smtp.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Message exceeding 72h retention moves to dead letter queue and can be manually requeued', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spacey-spooler-72h-'));
  const smtpPort = await getUnusedPort();
  let nowSec = 1_766_370_000;

  const app = new EdgeSpoolerApp({
    config: makeTestConfig(dir, smtpPort),
    logger: createLogger('error', true),
    nowSecFn: () => nowSec,
    enableJitter: false,
  });
  const { ingestPort, adminPort } = await app.start();

  try {
    const rawBody = 'Subject: 72h expire\r\n\r\nbody\r\n';
    const headers = buildSignedRequestHeaders({
      pathname: '/ingest',
      from: 'ext@example.com',
      to: 'hi@skotor.com',
      rawSize: Buffer.byteLength(rawBody),
      bodySha256: UNSIGNED_PAYLOAD_SENTINEL,
      timestampSec: nowSec,
    });
    const res = await fetch(`http://127.0.0.1:${ingestPort}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822', ...headers },
      body: rawBody,
    });
    assert.equal(res.status, 200);
    const { id } = (await res.json()) as { id: string };

    // Let initial failure finish, then jump forward past 72 hours (259200s)
    await app.worker.drainDue();
    nowSec += 259_201;
    await app.worker.drainDue();

    const deadMsg = app.storage.getMessage(id)!;
    assert.equal(deadMsg.status, 'dead');
    assert.ok(fs.existsSync(deadMsg.blobPath));

    // Start downstream SMTP and requeue dead message via Admin API -> must deliver cleanly
    const smtp = new MockSmtpServer();
    await smtp.start(smtpPort);
    try {
      const requeueRes = await fetch(`http://127.0.0.1:${adminPort}/api/v1/queue/messages/${id}/retry`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(requeueRes.status, 200);
      const requeueJson = (await requeueRes.json()) as { data: { message: { status: string } } };
      assert.equal(requeueJson.data.message.status, 'pending');

      await app.worker.drainDue();
      assert.equal(smtp.received.length, 1);
      assert.equal(app.storage.getMessage(id)!.status, 'delivered');
    } finally {
      await smtp.stop();
    }
  } finally {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Permanent SMTP 5xx immediately moves message to dead letter queue and can be deleted via Admin API', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spacey-spooler-5xx-'));
  const smtp = new MockSmtpServer();
  smtp.mode = { type: 'perm_fail_data', code: 554, message: '5.7.1 Rejected by policy' };
  const smtpPort = await smtp.start();
  const nowSec = 1_766_370_000;

  const app = new EdgeSpoolerApp({
    config: makeTestConfig(dir, smtpPort),
    logger: createLogger('error', true),
    nowSecFn: () => nowSec,
    enableJitter: false,
  });
  const { ingestPort, adminPort } = await app.start();

  try {
    const rawBody = 'Subject: spammy\r\n\r\nbody\r\n';
    const headers = buildSignedRequestHeaders({
      pathname: '/ingest',
      from: 'ext@example.com',
      to: 'hi@skotor.com',
      rawSize: Buffer.byteLength(rawBody),
      bodySha256: UNSIGNED_PAYLOAD_SENTINEL,
      timestampSec: nowSec,
    });
    const res = await fetch(`http://127.0.0.1:${ingestPort}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822', ...headers },
      body: rawBody,
    });
    assert.equal(res.status, 200);
    const { id } = (await res.json()) as { id: string };

    await app.worker.drainDue();
    const msg = app.storage.getMessage(id)!;
    assert.equal(msg.status, 'dead');
    assert.equal(msg.attemptCount, 1);
    assert.equal(msg.lastSmtpCode, 554);

    // Delete dead letter via Admin API
    const delRes = await fetch(`http://127.0.0.1:${adminPort}/api/v1/queue/messages/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(app.storage.getMessage(id), null);
    assert.equal(fs.existsSync(msg.blobPath), false);
  } finally {
    await app.stop();
    await smtp.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
