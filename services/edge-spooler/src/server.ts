import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BacklogAlerter } from './alerter.js';
import { CloudflareKvSyncer } from './cf-kv-sync.js';
import type { EdgeSpoolerConfig } from './config.js';
import {
  sha256Hex,
  timingSafeHexEqual,
  timingSafeStringEqual,
  verifySignedRequestHeaders,
} from './hmac.js';
import type { Logger } from './logger.js';
import { IngestRateLimiter } from './rate-limiter.js';
import { SpoolStorage, type MessageStatus, type RecipientStatus } from './storage.js';
import { DeliveryWorker, type DeliverFn } from './worker.js';

export interface EdgeSpoolerAppOptions {
  config: EdgeSpoolerConfig;
  logger: Logger;
  deliverFn?: DeliverFn;
  fetchFn?: typeof fetch;
  nowSecFn?: () => number;
  enableJitter?: boolean;
}

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`Message exceeds maximum allowed size of ${limit} bytes`);
    this.name = 'PayloadTooLargeError';
  }
}

class ClientAbortError extends Error {
  constructor(message = 'Client aborted request stream') {
    super(message);
    this.name = 'ClientAbortError';
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function getClientIp(req: IncomingMessage): string {
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0]!.trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

async function readSmallBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer | string>) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

async function streamBodyToTempFile(
  req: IncomingMessage,
  tempPath: string,
  maxBytes: number,
): Promise<{ sizeBytes: number; sha256: string }> {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(tempPath, 'wx', 0o600);
  const ws = fs.createWriteStream('', { fd, autoClose: false });
  let sizeBytes = 0;

  try {
    for await (const chunk of req as AsyncIterable<Buffer | string>) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      sizeBytes += buf.length;
      if (sizeBytes > maxBytes) {
        throw new PayloadTooLargeError(maxBytes);
      }
      hash.update(buf);
      if (!ws.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          ws.once('drain', resolve);
          ws.once('error', reject);
        });
      }
    }

    if (!req.complete) {
      throw new ClientAbortError();
    }

    await new Promise<void>((resolve, reject) => {
      ws.end((err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });

    // Flush to disk before SQLite commit for power-loss durability
    fs.fsyncSync(fd);
    fs.closeSync(fd);

    return {
      sizeBytes,
      sha256: hash.digest('hex'),
    };
  } catch (err) {
    ws.destroy();
    try {
      fs.closeSync(fd);
    } catch {
      // already closed
    }
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
}

function parseRecipientEntries(
  rawList: unknown,
): Array<{ address: string; status?: RecipientStatus }> {
  if (!Array.isArray(rawList)) {
    throw new Error('Expected an array of recipient entries');
  }
  return rawList.map((item) => {
    if (typeof item === 'string') {
      return { address: item, status: 'active' as RecipientStatus };
    }
    if (item && typeof item === 'object' && typeof (item as { address?: unknown }).address === 'string') {
      const obj = item as { address: string; status?: RecipientStatus };
      return { address: obj.address, status: obj.status };
    }
    throw new Error('Each recipient entry must be an email string or { address, status? } object');
  });
}

export class EdgeSpoolerApp {
  readonly config: EdgeSpoolerConfig;
  readonly storage: SpoolStorage;
  readonly worker: DeliveryWorker;
  readonly alerter: BacklogAlerter;
  readonly kvSyncer: CloudflareKvSyncer;
  readonly rateLimiter: IngestRateLimiter;
  private readonly logger: Logger;
  private readonly nowSecFn: () => number;
  private readonly startedAtSec: number;
  private readonly secrets: string[];
  private readonly sharedAdminListener: boolean;

  private ingestServer: http.Server | null = null;
  private adminServer: http.Server | null = null;

  constructor(opts: EdgeSpoolerAppOptions) {
    this.config = opts.config;
    this.logger = opts.logger;
    this.nowSecFn = opts.nowSecFn ?? (() => Math.floor(Date.now() / 1000));
    this.startedAtSec = this.nowSecFn();
    this.secrets = [opts.config.hmacSecret];
    if (opts.config.hmacSecretPrevious) {
      this.secrets.push(opts.config.hmacSecretPrevious);
    }

    this.storage = new SpoolStorage(opts.config.spoolDataDir);
    if (opts.config.bootstrapRecipients.length > 0) {
      const seeded = this.storage.bootstrapRecipients(opts.config.bootstrapRecipients, this.nowSecFn());
      if (seeded > 0) {
        this.logger.info('Bootstrapped initial recipient whitelist', { seeded });
      }
    }

    this.rateLimiter = new IngestRateLimiter(
      opts.config.rateLimitPerIpRpm,
      opts.config.rateLimitGlobalRpm,
    );
    this.kvSyncer = new CloudflareKvSyncer(opts.config, opts.logger, opts.fetchFn);
    this.worker = new DeliveryWorker({
      config: opts.config,
      storage: this.storage,
      logger: opts.logger,
      deliverFn: opts.deliverFn,
      nowSecFn: this.nowSecFn,
      enableJitter: opts.enableJitter,
    });
    this.alerter = new BacklogAlerter({
      config: opts.config,
      storage: this.storage,
      logger: opts.logger,
      fetchFn: opts.fetchFn,
      nowSecFn: this.nowSecFn,
    });

    this.sharedAdminListener =
      !opts.config.adminHost ||
      (opts.config.adminHost === opts.config.ingestHost &&
        opts.config.adminPort === opts.config.ingestPort &&
        opts.config.adminPort !== 0);
  }

  async start(): Promise<{ ingestPort: number; adminPort: number }> {
    this.ingestServer = http.createServer((req, res) => {
      void this.handleIngestListener(req, res);
    });
    this.ingestServer.headersTimeout = 15_000;
    this.ingestServer.requestTimeout = 60_000;

    const ingestPort = await this.listenServer(
      this.ingestServer,
      this.config.ingestHost,
      this.config.ingestPort,
    );

    let adminPort = ingestPort;
    if (!this.sharedAdminListener) {
      this.adminServer = http.createServer((req, res) => {
        void this.handleAdminListener(req, res);
      });
      this.adminServer.headersTimeout = 15_000;
      this.adminServer.requestTimeout = 30_000;
      adminPort = await this.listenServer(
        this.adminServer,
        this.config.adminHost,
        this.config.adminPort,
      );
    }

    this.worker.start();
    this.alerter.start();

    this.logger.info('SpaceY Edge Spooler started', {
      ingestListen: `${this.config.ingestHost}:${ingestPort}`,
      adminListen: this.sharedAdminListener
        ? `${this.config.ingestHost}:${ingestPort} (shared)`
        : `${this.config.adminHost}:${adminPort}`,
      smtpTarget: `${this.config.smtpHost}:${this.config.smtpPort}`,
      spoolDataDir: this.config.spoolDataDir,
    });

    return { ingestPort, adminPort };
  }

  async stop(): Promise<void> {
    this.alerter.stop();
    await this.worker.stop();
    await Promise.all([
      this.closeServer(this.ingestServer),
      this.closeServer(this.adminServer),
    ]);
    this.ingestServer = null;
    this.adminServer = null;
    this.storage.close();
    this.logger.info('SpaceY Edge Spooler stopped cleanly');
  }

  private listenServer(server: http.Server, host: string, port: number): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        const addr = server.address() as AddressInfo | null;
        resolve(addr?.port ?? port);
      });
    });
  }

  private closeServer(server: http.Server | null): Promise<void> {
    if (!server) return Promise.resolve();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  // =========================================================================
  // Ingest Listener (exposed to Caddy on 127.0.0.1:8085)
  // =========================================================================

  private async handleIngestListener(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/readyz')) {
        this.handleHealthz(res);
        return;
      }

      if (method === 'POST' && (url.pathname === '/ingest' || url.pathname === '/ingest/email')) {
        await this.handleIngestEmail(req, res, url.pathname);
        return;
      }

      if (method === 'POST' && url.pathname === '/ingest/check') {
        await this.handleIngestCheck(req, res, url.pathname);
        return;
      }

      if (this.sharedAdminListener && url.pathname.startsWith('/api/v1/')) {
        await this.handleAdminRoutes(req, res, method, url);
        return;
      }

      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Endpoint not found' } });
    } catch (err) {
      this.logger.error('Unhandled error in ingest listener', {
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
      }
    }
  }

  private handleHealthz(res: ServerResponse): void {
    const nowSec = this.nowSecFn();
    const sqliteOk = this.storage.ping();
    const stats = this.storage.getQueueStats(nowSec);
    sendJson(res, sqliteOk ? 200 : 503, {
      status: sqliteOk ? 'ok' : 'degraded',
      sqlite: sqliteOk,
      queuedTotal: stats.queuedTotal,
      oldestPendingAgeSeconds: stats.oldestPendingAgeSeconds,
      backlogAlertActive: this.alerter.isAlertActive(),
      uptimeSeconds: Math.max(0, nowSec - this.startedAtSec),
    });
  }

  private async handleIngestCheck(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const clientIp = getClientIp(req);
    const rate = this.rateLimiter.check(clientIp);
    if (!rate.allowed) {
      sendJson(
        res,
        429,
        { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
        { 'Retry-After': String(rate.retryAfterSeconds) },
      );
      return;
    }

    const nowSec = this.nowSecFn();
    const verification = verifySignedRequestHeaders({
      method: 'POST',
      pathname,
      headers: req.headers,
      secrets: this.secrets,
      maxSkewSeconds: this.config.hmacMaxSkewSeconds,
      allowUnsignedPayload: false,
      nowSeconds: nowSec,
    });

    if (!verification.ok) {
      sendJson(res, 401, {
        error: { code: verification.code, message: verification.message },
      });
      return;
    }

    const fresh = this.storage.recordNonceIfFresh(
      verification.fields.nonce,
      this.config.hmacMaxSkewSeconds * 2,
      nowSec,
    );
    if (!fresh) {
      sendJson(res, 401, {
        error: { code: 'REPLAY_DETECTED', message: 'Duplicate request nonce rejected' },
      });
      return;
    }

    let bodyBuf: Buffer;
    try {
      bodyBuf = await readSmallBody(req, 8192);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: { code: 'PAYLOAD_TOO_LARGE', message: err.message } });
        return;
      }
      throw err;
    }

    const computedSha = sha256Hex(bodyBuf);
    if (!timingSafeHexEqual(computedSha, verification.fields.bodySha256)) {
      sendJson(res, 401, {
        error: { code: 'BODY_HASH_MISMATCH', message: 'Request body SHA-256 does not match signed header' },
      });
      return;
    }

    const match = this.storage.checkRecipient(
      verification.fields.envelopeTo,
      this.config.allowSubaddressing,
    );

    if (!match.allowed) {
      sendJson(res, 404, {
        allowed: false,
        error: {
          code: 'RECIPIENT_UNKNOWN',
          smtpCode: '550 5.1.1 User unknown',
          message: 'Recipient address is not authorized',
        },
      });
      return;
    }

    sendJson(res, 200, {
      allowed: true,
      matchedRecipient: match.matchedRecipient,
      status: match.status,
    });
  }

  private async handleIngestEmail(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const clientIp = getClientIp(req);
    const rate = this.rateLimiter.check(clientIp);
    if (!rate.allowed) {
      sendJson(
        res,
        429,
        { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
        { 'Retry-After': String(rate.retryAfterSeconds) },
      );
      return;
    }

    const declaredContentLength = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declaredContentLength) && declaredContentLength > this.config.maxMessageBytes) {
      sendJson(res, 413, {
        error: {
          code: 'MESSAGE_TOO_LARGE',
          smtpCode: '552 5.3.4 Message size exceeds fixed maximum message size',
          message: `Message exceeds max limit (${this.config.maxMessageBytes} bytes)`,
        },
      });
      return;
    }

    const nowSec = this.nowSecFn();
    const verification = verifySignedRequestHeaders({
      method: 'POST',
      pathname,
      headers: req.headers,
      secrets: this.secrets,
      maxSkewSeconds: this.config.hmacMaxSkewSeconds,
      allowUnsignedPayload: this.config.allowUnsignedPayload,
      nowSeconds: nowSec,
    });

    if (!verification.ok) {
      this.logger.warn('Rejected unauthenticated ingest request', {
        ip: clientIp,
        code: verification.code,
      });
      sendJson(res, 401, {
        error: { code: verification.code, message: verification.message },
      });
      return;
    }

    if (verification.rawSizeBytes > this.config.maxMessageBytes) {
      sendJson(res, 413, {
        error: {
          code: 'MESSAGE_TOO_LARGE',
          smtpCode: '552 5.3.4 Message size exceeds fixed maximum message size',
          message: `Declared raw size exceeds max limit (${this.config.maxMessageBytes} bytes)`,
        },
      });
      return;
    }

    const fresh = this.storage.recordNonceIfFresh(
      verification.fields.nonce,
      this.config.hmacMaxSkewSeconds * 2,
      nowSec,
    );
    if (!fresh) {
      this.logger.warn('Rejected replayed ingest request', {
        ip: clientIp,
        nonce: verification.fields.nonce,
      });
      sendJson(res, 401, {
        error: { code: 'REPLAY_DETECTED', message: 'Duplicate request nonce rejected' },
      });
      return;
    }

    const recipientCheck = this.storage.checkRecipient(
      verification.fields.envelopeTo,
      this.config.allowSubaddressing,
    );
    if (!recipientCheck.allowed) {
      this.logger.info('Rejected unknown or suspended recipient at spooler', {
        to: verification.fields.envelopeTo,
        status: recipientCheck.status,
      });
      sendJson(res, 404, {
        error: {
          code: 'RECIPIENT_UNKNOWN',
          smtpCode: '550 5.1.1 User unknown',
          message: 'Recipient address is not in whitelist',
        },
      });
      return;
    }

    const id = this.storage.allocateMessageId();
    const tempPath = this.storage.getBlobTempPath(id);
    const finalPath = this.storage.getBlobFinalPath(id);

    let streamed: { sizeBytes: number; sha256: string };
    try {
      streamed = await streamBodyToTempFile(req, tempPath, this.config.maxMessageBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, {
          error: {
            code: 'MESSAGE_TOO_LARGE',
            smtpCode: '552 5.3.4 Message size exceeds fixed maximum message size',
            message: err.message,
          },
        });
        return;
      }
      if (err instanceof ClientAbortError) {
        sendJson(res, 400, {
          error: { code: 'CLIENT_ABORTED', message: err.message },
        });
        return;
      }
      throw err;
    }

    if (streamed.sizeBytes === 0) {
      fs.rmSync(tempPath, { force: true });
      sendJson(res, 400, {
        error: { code: 'EMPTY_BODY', message: 'Raw RFC822 message body cannot be empty' },
      });
      return;
    }

    if (
      !verification.isUnsignedPayload &&
      !timingSafeHexEqual(streamed.sha256, verification.fields.bodySha256)
    ) {
      fs.rmSync(tempPath, { force: true });
      sendJson(res, 401, {
        error: {
          code: 'BODY_HASH_MISMATCH',
          message: 'Streamed body SHA-256 does not match X-SpaceY-Body-SHA256',
        },
      });
      return;
    }

    fs.renameSync(tempPath, finalPath);

    let queued;
    try {
      queued = this.storage.enqueueMessage({
        id,
        envelopeFrom: verification.fields.envelopeFrom,
        envelopeTo: verification.fields.envelopeTo,
        sizeBytes: streamed.sizeBytes,
        sha256: streamed.sha256,
        blobPath: finalPath,
        maxAgeSeconds: this.config.queueMaxAgeSeconds,
        nowSec,
      });
    } catch (err) {
      fs.rmSync(finalPath, { force: true });
      throw err;
    }

    this.worker.notify();

    this.logger.info('Accepted inbound email into persistent SQLite spool', {
      id: queued.id,
      to: queued.envelopeTo,
      sizeBytes: queued.sizeBytes,
      matchedRecipient: recipientCheck.matchedRecipient,
    });

    sendJson(res, 200, {
      ok: true,
      id: queued.id,
      envelopeFrom: queued.envelopeFrom,
      envelopeTo: queued.envelopeTo,
      sizeBytes: queued.sizeBytes,
      sha256: queued.sha256,
      queuedAt: new Date(queued.createdAt * 1000).toISOString(),
      expiresAt: new Date(queued.expiresAt * 1000).toISOString(),
    });
  }

  // =========================================================================
  // Admin & Monitoring Listener (WireGuard 10.8.0.1:8086 / 127.0.0.1:8086)
  // =========================================================================

  private async handleAdminListener(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/readyz')) {
        this.handleHealthz(res);
        return;
      }

      if (url.pathname.startsWith('/api/v1/')) {
        await this.handleAdminRoutes(req, res, method, url);
        return;
      }

      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Admin endpoint not found' } });
    } catch (err) {
      this.logger.error('Unhandled error in admin listener', {
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
      }
    }
  }

  private verifyAdminBearer(req: IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) {
      return false;
    }
    const token = auth.slice('Bearer '.length).trim();
    if (!token) return false;
    return timingSafeStringEqual(token, this.config.adminApiToken);
  }

  private async handleAdminRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    url: URL,
  ): Promise<void> {
    if (!this.verifyAdminBearer(req)) {
      sendJson(res, 401, {
        error: { code: 'UNAUTHORIZED', message: 'Missing or invalid Bearer token' },
      });
      return;
    }

    const pathname = url.pathname;

    // 1. Whitelist GET
    if (method === 'GET' && pathname === '/api/v1/whitelist') {
      const result = this.storage.listRecipients();
      sendJson(res, 200, {
        data: {
          version: result.version,
          count: result.recipients.length,
          recipients: result.recipients,
        },
      });
      return;
    }

    // 2. Whitelist Full Replace PUT
    if (method === 'PUT' && pathname === '/api/v1/whitelist') {
      const json = await this.parseAdminJsonBody(req, res);
      if (json === null) return;
      try {
        const prev = this.storage.listRecipients().recipients.map((r) => r.address);
        const entries = parseRecipientEntries((json as { recipients?: unknown }).recipients);
        const updated = this.storage.replaceWhitelist(entries, this.nowSecFn());
        const kvSync = await this.kvSyncer.syncFullReplace(prev, updated.normalized);
        sendJson(res, 200, {
          data: {
            version: updated.version,
            count: updated.count,
            kvSync,
          },
        });
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    // 3. Whitelist Incremental Upsert POST
    if (method === 'POST' && pathname === '/api/v1/whitelist/entries') {
      const json = await this.parseAdminJsonBody(req, res);
      if (json === null) return;
      try {
        const body = json as { entries?: unknown; address?: unknown; status?: RecipientStatus };
        const entries =
          body.entries !== undefined
            ? parseRecipientEntries(body.entries)
            : typeof body.address === 'string'
              ? [{ address: body.address, status: body.status }]
              : (() => {
                  throw new Error('Provide either "entries" array or "address" string');
                })();
        const result = this.storage.upsertRecipients(entries, this.nowSecFn());
        const kvSync = await this.kvSyncer.syncUpserts(result.upserted);
        sendJson(res, 200, {
          data: {
            version: result.version,
            upserted: result.upserted,
            kvSync,
          },
        });
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    // 4. Whitelist Incremental Delete (bulk)
    if (method === 'DELETE' && pathname === '/api/v1/whitelist/entries') {
      const json = await this.parseAdminJsonBody(req, res);
      if (json === null) return;
      try {
        const addresses = (json as { addresses?: unknown }).addresses;
        if (!Array.isArray(addresses) || !addresses.every((a) => typeof a === 'string')) {
          throw new Error('Expected "addresses" string array');
        }
        const result = this.storage.deleteRecipients(addresses);
        const kvSync = await this.kvSyncer.syncDeletes(result.deleted);
        sendJson(res, 200, {
          data: {
            version: result.version,
            deleted: result.deleted,
            kvSync,
          },
        });
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    // 5. Whitelist Single Delete
    const singleDeleteMatch = /^\/api\/v1\/whitelist\/entries\/(.+)$/.exec(pathname);
    if (method === 'DELETE' && singleDeleteMatch) {
      try {
        const address = decodeURIComponent(singleDeleteMatch[1]!);
        const result = this.storage.deleteRecipients([address]);
        const kvSync = await this.kvSyncer.syncDeletes(result.deleted);
        sendJson(res, 200, {
          data: {
            version: result.version,
            deleted: result.deleted,
            kvSync,
          },
        });
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    // 6. Queue Stats & Monitoring
    if (method === 'GET' && pathname === '/api/v1/queue/stats') {
      const nowSec = this.nowSecFn();
      const stats = this.storage.getQueueStats(nowSec);
      const mem = process.memoryUsage();
      sendJson(res, 200, {
        data: {
          ...stats,
          backlogThresholdSeconds: this.config.alertBacklogThresholdSeconds,
          backlogAlertActive: this.alerter.isAlertActive(),
          uptimeSeconds: Math.max(0, nowSec - this.startedAtSec),
          memoryRssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
        },
      });
      return;
    }

    // 7. Queue Messages List
    if (method === 'GET' && pathname === '/api/v1/queue/messages') {
      const statusParam = url.searchParams.get('status') ?? undefined;
      const limitParam = Number(url.searchParams.get('limit') ?? '50');
      const validStatuses: MessageStatus[] = ['pending', 'delivering', 'retry', 'delivered', 'dead'];
      if (statusParam && !validStatuses.includes(statusParam as MessageStatus)) {
        sendJson(res, 400, {
          error: { code: 'VALIDATION_ERROR', message: `Invalid status filter: ${statusParam}` },
        });
        return;
      }
      const messages = this.storage.listMessages({
        status: statusParam as MessageStatus | undefined,
        limit: Number.isFinite(limitParam) ? limitParam : 50,
      });
      sendJson(res, 200, {
        data: {
          messages: messages.map(({ blobPath: _blobPath, ...rest }) => rest),
        },
      });
      return;
    }

    // 8. Queue Flush (expedite retries)
    if (method === 'POST' && pathname === '/api/v1/queue/flush') {
      const expedited = this.storage.expediteRetryMessages(this.nowSecFn());
      this.worker.notify();
      sendJson(res, 200, { data: { expedited } });
      return;
    }

    // 9. Requeue single message
    const retryMatch = /^\/api\/v1\/queue\/messages\/([^/]+)\/retry$/.exec(pathname);
    if (method === 'POST' && retryMatch) {
      try {
        const msg = this.storage.requeueMessage(
          retryMatch[1]!,
          this.config.queueMaxAgeSeconds,
          this.nowSecFn(),
        );
        if (!msg) {
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Message not found' } });
          return;
        }
        this.worker.notify();
        const { blobPath: _blobPath, ...safeMsg } = msg;
        sendJson(res, 200, { data: { message: safeMsg } });
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    // 10. Delete single dead letter message
    const deleteMsgMatch = /^\/api\/v1\/queue\/messages\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && deleteMsgMatch) {
      const deleted = this.storage.deleteDeadMessage(deleteMsgMatch[1]!);
      if (!deleted) {
        sendJson(res, 404, {
          error: { code: 'NOT_FOUND', message: 'Dead message not found (only dead messages can be deleted)' },
        });
        return;
      }
      sendJson(res, 200, { data: { deleted: true } });
      return;
    }

    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Admin API endpoint not found' } });
  }

  private async parseAdminJsonBody(req: IncomingMessage, res: ServerResponse): Promise<unknown | null> {
    try {
      const buf = await readSmallBody(req, 1024 * 1024); // 1 MiB max for whitelist JSON
      return JSON.parse(buf.toString('utf8'));
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: { code: 'PAYLOAD_TOO_LARGE', message: err.message } });
        return null;
      }
      sendJson(res, 400, {
        error: { code: 'INVALID_JSON', message: 'Request body must be valid JSON' },
      });
      return null;
    }
  }
}
