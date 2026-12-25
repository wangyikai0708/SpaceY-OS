import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handleInboundEmail, REJECT_USER_UNKNOWN } from '../../../workers/email-inbound/src/index.js';
import type { EmailMessageLike, KvNamespaceLike, WorkerEnv } from '../../../workers/email-inbound/src/types.js';
import type { EdgeSpoolerConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { EdgeSpoolerApp } from '../src/server.js';
import { MockSmtpServer } from './mock-smtp.js';

const HMAC_SECRET = '9'.repeat(64);
const ADMIN_TOKEN = '8'.repeat(64);

function makeMockEmail(from: string, to: string, rawText: string): {
  message: EmailMessageLike;
  getRejectedReason: () => string | null;
} {
  const bytes = new TextEncoder().encode(rawText);
  let rejectedReason: string | null = null;
  const raw = new ReadableStream<Uint8Array>({
    start(controller) {
      // Split into multiple chunks to exercise true streaming
      const mid = Math.floor(bytes.length / 2);
      controller.enqueue(bytes.subarray(0, mid));
      controller.enqueue(bytes.subarray(mid));
      controller.close();
    },
  });
  return {
    message: {
      from,
      to,
      raw,
      rawSize: bytes.byteLength,
      setReject(reason: string) {
        rejectedReason = reason;
      },
    },
    getRejectedReason: () => rejectedReason,
  };
}

async function getUnusedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test('End-to-end: Cloudflare Email Worker -> VPS Edge Spooler -> WireGuard/Stalwart Mock SMTP 2525', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spacey-e2e-'));
  const smtpPort = await getUnusedPort();
  let nowSec = 1_766_380_000;

  const config: EdgeSpoolerConfig = {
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
    bootstrapRecipients: ['hi@skotor.com', 'ops@brandb.com'],
    rateLimitPerIpRpm: 120,
    rateLimitGlobalRpm: 600,
    smtpHost: '127.0.0.1',
    smtpPort,
    smtpHeloDomain: 'ingest.skotor.com',
    smtpStartTls: 'off',
    smtpTlsRejectUnauthorized: true,
    smtpConnectTimeoutMs: 1500,
    smtpCommandTimeoutMs: 3000,
    deliveryPollIntervalMs: 60_000,
    deliveryConcurrency: 2,
    retryBackoffSeconds: [30, 120, 600, 1800],
    queueMaxAgeSeconds: 259_200,
    deliveredRetentionSeconds: 604_800,
    alertBacklogThresholdSeconds: 900,
    alertCheckIntervalMs: 60_000,
    alertCooldownSeconds: 1800,
    logLevel: 'error',
  };

  const app = new EdgeSpoolerApp({
    config,
    logger: createLogger('error', true),
    nowSecFn: () => nowSec,
    enableJitter: false,
  });

  const { ingestPort } = await app.start();
  const ingestUrl = `http://127.0.0.1:${ingestPort}/ingest`;
  const smtp = new MockSmtpServer();

  try {
    // Case A: WHITELIST_MODE=auto without KV -> remote preflight rejects unknown recipient with 550
    const remoteEnv: WorkerEnv = {
      EDGE_INGEST_URL: ingestUrl,
      EDGE_HMAC_SECRET: HMAC_SECRET,
      WHITELIST_MODE: 'auto',
    };

    const spam = makeMockEmail('spammer@evil.test', 'nobody@skotor.com', 'Subject: Spam\r\n\r\nBuy now\r\n');
    const spamOutcome = await handleInboundEmail(spam.message, remoteEnv, undefined, {
      nowSecFn: () => nowSec,
    });
    assert.equal(spamOutcome.action, 'rejected');
    assert.equal(spam.getRejectedReason(), REJECT_USER_UNKNOWN);
    assert.equal(app.storage.getQueueStats(nowSec).queuedTotal, 0);

    // Case B: Pi5 SMTP 2525 is OFFLINE; Worker streams valid email (with KV cache) -> Spooler returns 200 OK
    const kvMap = new Map<string, string>([
      ['rcpt:hi@skotor.com', JSON.stringify({ status: 'active' })],
    ]);
    const kvMock: KvNamespaceLike = {
      async get(key: string) {
        return kvMap.get(key) ?? null;
      },
    };
    const kvEnv: WorkerEnv = {
      EDGE_INGEST_URL: ingestUrl,
      EDGE_HMAC_SECRET: HMAC_SECRET,
      RECIPIENT_WHITELIST_KV: kvMock,
      WHITELIST_MODE: 'auto',
    };

    const validRaw =
      'From: Alice <alice@gmail.com>\r\nTo: hi+vip@skotor.com\r\nSubject: E2E Test\r\n\r\nHello through CF Worker + Spooler!\r\n.Dot line preserved\r\n';
    const legit = makeMockEmail('alice@gmail.com', 'hi+vip@skotor.com', validRaw);
    const legitOutcome = await handleInboundEmail(legit.message, kvEnv, undefined, {
      nowSecFn: () => nowSec,
    });
    assert.equal(legitOutcome.action, 'accepted');
    assert.equal(legit.getRejectedReason(), null);
    assert.ok(legitOutcome.spoolerId);

    // Attempt delivery while Pi5 offline -> enters retry
    await app.worker.drainDue();
    assert.equal(app.storage.getMessage(legitOutcome.spoolerId!)!.status, 'retry');
    assert.equal(smtp.received.length, 0);

    // Pi5 comes online -> advance 30s -> message arrives intact at Mock SMTP 2525
    await smtp.start(smtpPort);
    nowSec += 30;
    await app.worker.drainDue();

    assert.equal(smtp.received.length, 1);
    assert.equal(smtp.received[0]!.mailFrom, 'alice@gmail.com');
    assert.deepEqual(smtp.received[0]!.rcptTo, ['hi+vip@skotor.com']);
    assert.equal(
      smtp.received[0]!.data,
      'From: Alice <alice@gmail.com>\r\nTo: hi+vip@skotor.com\r\nSubject: E2E Test\r\n\r\nHello through CF Worker + Spooler!\r\n.Dot line preserved',
    );
    assert.equal(app.storage.getMessage(legitOutcome.spoolerId!)!.status, 'delivered');
  } finally {
    await app.stop();
    await smtp.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
