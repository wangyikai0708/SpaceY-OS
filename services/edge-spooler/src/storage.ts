import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeEnvelopeAddress, stripSubaddress } from './hmac.js';

export type MessageStatus = 'pending' | 'delivering' | 'retry' | 'delivered' | 'dead';
export type RecipientStatus = 'active' | 'suspended_archive' | 'suspended_reject';

export interface QueueMessage {
  id: string;
  envelopeFrom: string;
  envelopeTo: string;
  sizeBytes: number;
  sha256: string;
  blobPath: string;
  status: MessageStatus;
  attemptCount: number;
  nextAttemptAt: number; // unix seconds
  createdAt: number; // unix seconds
  expiresAt: number; // unix seconds
  lastError: string | null;
  lastSmtpCode: number | null;
  deliveredAt: number | null;
  updatedAt: number;
}

export interface RecipientRecord {
  address: string;
  domain: string;
  status: RecipientStatus;
  updatedAt: number;
}

export interface WhitelistMatch {
  allowed: boolean;
  matchedRecipient: string | null;
  status: RecipientStatus | null;
}

export interface QueueStats {
  pendingCount: number;
  retryCount: number;
  deliveringCount: number;
  deadCount: number;
  deliveredTotal: number;
  queuedTotal: number;
  oldestPendingCreatedAt: number | null;
  oldestPendingAgeSeconds: number;
  whitelistCount: number;
  whitelistVersion: number;
}

export interface EnqueueInput {
  id: string;
  envelopeFrom: string;
  envelopeTo: string;
  sizeBytes: number;
  sha256: string;
  blobPath: string;
  maxAgeSeconds: number;
  nowSec?: number;
}

function rowToMessage(row: Record<string, unknown>): QueueMessage {
  return {
    id: String(row.id),
    envelopeFrom: String(row.envelope_from),
    envelopeTo: String(row.envelope_to),
    sizeBytes: Number(row.size_bytes),
    sha256: String(row.sha256),
    blobPath: String(row.blob_path),
    status: String(row.status) as MessageStatus,
    attemptCount: Number(row.attempt_count),
    nextAttemptAt: Number(row.next_attempt_at),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    lastSmtpCode:
      row.last_smtp_code === null || row.last_smtp_code === undefined ? null : Number(row.last_smtp_code),
    deliveredAt:
      row.delivered_at === null || row.delivered_at === undefined ? null : Number(row.delivered_at),
    updatedAt: Number(row.updated_at),
  };
}

export class SpoolStorage {
  readonly dataDir: string;
  readonly blobsDir: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.blobsDir = path.join(this.dataDir, 'blobs');
    this.dbPath = path.join(this.dataDir, 'spooler.sqlite');

    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
    this.recoverInterruptedState();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        envelope_from TEXT NOT NULL,
        envelope_to TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        blob_path TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'delivering', 'retry', 'delivered', 'dead')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_error TEXT,
        last_smtp_code INTEGER,
        delivered_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_status_next
        ON messages (status, next_attempt_at);

      CREATE INDEX IF NOT EXISTS idx_messages_created
        ON messages (created_at);

      CREATE TABLE IF NOT EXISTS recipients (
        address TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended_archive', 'suspended_reject')),
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_recipients_domain
        ON recipients (domain);

      CREATE TABLE IF NOT EXISTS replay_nonces (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_replay_nonces_expires
        ON replay_nonces (expires_at);

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      INSERT OR IGNORE INTO meta (key, value) VALUES ('whitelist_version', '1');
    `);
  }

  /**
   * Resets any messages left in 'delivering' after an unclean shutdown back to 'pending',
   * and removes orphaned partial `.tmp` blob files.
   */
  private recoverInterruptedState(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        `UPDATE messages
         SET status = 'pending', next_attempt_at = ?, updated_at = ?
         WHERE status = 'delivering'`,
      )
      .run(nowSec, nowSec);

    try {
      const files = fs.readdirSync(this.blobsDir);
      for (const file of files) {
        if (file.endsWith('.tmp')) {
          fs.rmSync(path.join(this.blobsDir, file), { force: true });
        }
      }
    } catch {
      // Ignore cleanup errors on startup
    }
  }

  close(): void {
    this.db.close();
  }

  ping(): boolean {
    const row = this.db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  allocateMessageId(): string {
    return crypto.randomUUID();
  }

  getBlobFinalPath(id: string): string {
    return path.join(this.blobsDir, `${id}.eml`);
  }

  getBlobTempPath(id: string): string {
    return path.join(this.blobsDir, `${id}.eml.tmp`);
  }

  // =========================================================================
  // Replay Nonce Protection
  // =========================================================================

  /**
   * Records a nonce if not already seen within its TTL window.
   * Returns true if fresh and recorded; false if replay detected.
   */
  recordNonceIfFresh(nonce: string, ttlSeconds: number, nowSec = Math.floor(Date.now() / 1000)): boolean {
    // Opportunistically purge expired nonces
    this.db.prepare('DELETE FROM replay_nonces WHERE expires_at <= ?').run(nowSec);
    const expiresAt = nowSec + Math.max(60, ttlSeconds);
    const result = this.db
      .prepare('INSERT OR IGNORE INTO replay_nonces (nonce, expires_at) VALUES (?, ?)')
      .run(nonce, expiresAt);
    return Number(result.changes) === 1;
  }

  // =========================================================================
  // Recipient Whitelist
  // =========================================================================

  bootstrapRecipients(addresses: string[], nowSec = Math.floor(Date.now() / 1000)): number {
    if (addresses.length === 0) return 0;
    let inserted = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO recipients (address, domain, status, updated_at)
         VALUES (?, ?, 'active', ?)`,
      );
      for (const raw of addresses) {
        const normalized = normalizeEnvelopeAddress(raw, false);
        if (!normalized) continue;
        const domain = normalized.slice(normalized.lastIndexOf('@') + 1);
        const res = stmt.run(normalized, domain, nowSec);
        if (Number(res.changes) > 0) inserted += 1;
      }
      if (inserted > 0) {
        this.bumpWhitelistVersion();
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return inserted;
  }

  checkRecipient(rawAddress: string, allowSubaddressing: boolean): WhitelistMatch {
    const normalized = normalizeEnvelopeAddress(rawAddress, false);
    if (!normalized) {
      return { allowed: false, matchedRecipient: null, status: null };
    }

    const stmt = this.db.prepare('SELECT address, status FROM recipients WHERE address = ?');
    const exact = stmt.get(normalized) as { address: string; status: RecipientStatus } | undefined;
    if (exact) {
      return {
        allowed: exact.status === 'active' || exact.status === 'suspended_archive',
        matchedRecipient: exact.address,
        status: exact.status,
      };
    }

    if (allowSubaddressing) {
      const base = stripSubaddress(normalized);
      if (base) {
        const baseRow = stmt.get(base) as { address: string; status: RecipientStatus } | undefined;
        if (baseRow) {
          return {
            allowed: baseRow.status === 'active' || baseRow.status === 'suspended_archive',
            matchedRecipient: baseRow.address,
            status: baseRow.status,
          };
        }
      }
    }

    return { allowed: false, matchedRecipient: null, status: null };
  }

  listRecipients(): { version: number; recipients: RecipientRecord[] } {
    const rows = this.db
      .prepare('SELECT address, domain, status, updated_at FROM recipients ORDER BY address ASC')
      .all() as Array<Record<string, unknown>>;
    return {
      version: this.getWhitelistVersion(),
      recipients: rows.map((r) => ({
        address: String(r.address),
        domain: String(r.domain),
        status: String(r.status) as RecipientStatus,
        updatedAt: Number(r.updated_at),
      })),
    };
  }

  replaceWhitelist(
    entries: Array<{ address: string; status?: RecipientStatus }>,
    nowSec = Math.floor(Date.now() / 1000),
  ): { version: number; count: number; normalized: RecipientRecord[] } {
    const deduped = new Map<string, RecipientRecord>();
    for (const entry of entries) {
      const addr = normalizeEnvelopeAddress(entry.address, false);
      if (!addr) {
        throw new Error(`Invalid recipient address: ${entry.address}`);
      }
      const status: RecipientStatus = entry.status ?? 'active';
      if (status !== 'active' && status !== 'suspended_archive' && status !== 'suspended_reject') {
        throw new Error(`Invalid recipient status for ${addr}: ${String(status)}`);
      }
      const domain = addr.slice(addr.lastIndexOf('@') + 1);
      deduped.set(addr, { address: addr, domain, status, updatedAt: nowSec });
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM recipients');
      const insert = this.db.prepare(
        'INSERT INTO recipients (address, domain, status, updated_at) VALUES (?, ?, ?, ?)',
      );
      for (const rec of deduped.values()) {
        insert.run(rec.address, rec.domain, rec.status, rec.updatedAt);
      }
      const version = this.bumpWhitelistVersion();
      this.db.exec('COMMIT');
      return {
        version,
        count: deduped.size,
        normalized: Array.from(deduped.values()),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  upsertRecipients(
    entries: Array<{ address: string; status?: RecipientStatus }>,
    nowSec = Math.floor(Date.now() / 1000),
  ): { version: number; upserted: RecipientRecord[] } {
    const normalizedList: RecipientRecord[] = [];
    for (const entry of entries) {
      const addr = normalizeEnvelopeAddress(entry.address, false);
      if (!addr) {
        throw new Error(`Invalid recipient address: ${entry.address}`);
      }
      const status: RecipientStatus = entry.status ?? 'active';
      if (status !== 'active' && status !== 'suspended_archive' && status !== 'suspended_reject') {
        throw new Error(`Invalid recipient status for ${addr}: ${String(status)}`);
      }
      const domain = addr.slice(addr.lastIndexOf('@') + 1);
      normalizedList.push({ address: addr, domain, status, updatedAt: nowSec });
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare(
        `INSERT INTO recipients (address, domain, status, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(address) DO UPDATE SET
           domain = excluded.domain,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      );
      for (const rec of normalizedList) {
        stmt.run(rec.address, rec.domain, rec.status, rec.updatedAt);
      }
      const version = this.bumpWhitelistVersion();
      this.db.exec('COMMIT');
      return { version, upserted: normalizedList };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  deleteRecipients(addresses: string[]): { version: number; deleted: string[] } {
    const normalized: string[] = [];
    for (const raw of addresses) {
      const addr = normalizeEnvelopeAddress(raw, false);
      if (!addr) {
        throw new Error(`Invalid recipient address: ${raw}`);
      }
      normalized.push(addr);
    }

    const deleted: string[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare('DELETE FROM recipients WHERE address = ?');
      for (const addr of normalized) {
        const res = stmt.run(addr);
        if (Number(res.changes) > 0) deleted.push(addr);
      }
      const version = this.bumpWhitelistVersion();
      this.db.exec('COMMIT');
      return { version, deleted };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private getWhitelistVersion(): number {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = 'whitelist_version'")
      .get() as { value: string } | undefined;
    return row ? Number(row.value) : 1;
  }

  private bumpWhitelistVersion(): number {
    const next = this.getWhitelistVersion() + 1;
    this.db
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('whitelist_version', ?)")
      .run(String(next));
    return next;
  }

  // =========================================================================
  // Persistent Spool Queue Operations
  // =========================================================================

  enqueueMessage(input: EnqueueInput): QueueMessage {
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    const expiresAt = nowSec + input.maxAgeSeconds;

    this.db
      .prepare(
        `INSERT INTO messages (
          id, envelope_from, envelope_to, size_bytes, sha256, blob_path,
          status, attempt_count, next_attempt_at, created_at, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.envelopeFrom,
        input.envelopeTo,
        input.sizeBytes,
        input.sha256,
        input.blobPath,
        nowSec,
        nowSec,
        expiresAt,
        nowSec,
      );

    return this.getMessage(input.id)!;
  }

  getMessage(id: string): QueueMessage | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToMessage(row) : null;
  }

  listMessages(opts?: { status?: MessageStatus; limit?: number }): QueueMessage[] {
    const limit = Math.min(200, Math.max(1, opts?.limit ?? 50));
    const rows = opts?.status
      ? (this.db
          .prepare('SELECT * FROM messages WHERE status = ? ORDER BY created_at DESC LIMIT ?')
          .all(opts.status, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM messages ORDER BY created_at DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map(rowToMessage);
  }

  /**
   * Atomically claims up to `limit` due messages (status in pending/retry and next_attempt_at <= nowSec)
   * and transitions them to 'delivering'.
   */
  claimDueMessages(limit: number, nowSec = Math.floor(Date.now() / 1000)): QueueMessage[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM messages
           WHERE status IN ('pending', 'retry') AND next_attempt_at <= ?
           ORDER BY next_attempt_at ASC, created_at ASC
           LIMIT ?`,
        )
        .all(nowSec, limit) as Array<Record<string, unknown>>;

      if (rows.length === 0) {
        this.db.exec('COMMIT');
        return [];
      }

      const update = this.db.prepare(
        `UPDATE messages
         SET status = 'delivering', updated_at = ?
         WHERE id = ?`,
      );
      const claimed: QueueMessage[] = [];
      for (const row of rows) {
        const msg = rowToMessage(row);
        update.run(nowSec, msg.id);
        msg.status = 'delivering';
        msg.updatedAt = nowSec;
        claimed.push(msg);
      }

      this.db.exec('COMMIT');
      return claimed;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  markDelivered(id: string, nowSec = Math.floor(Date.now() / 1000)): void {
    const msg = this.getMessage(id);
    this.db
      .prepare(
        `UPDATE messages
         SET status = 'delivered',
             attempt_count = attempt_count + 1,
             delivered_at = ?,
             last_error = NULL,
             last_smtp_code = 250,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(nowSec, nowSec, id);

    if (msg?.blobPath) {
      fs.rmSync(msg.blobPath, { force: true });
    }
  }

  markRetry(
    id: string,
    nextAttemptAt: number,
    errorMessage: string,
    smtpCode: number | null,
    nowSec = Math.floor(Date.now() / 1000),
  ): void {
    this.db
      .prepare(
        `UPDATE messages
         SET status = 'retry',
             attempt_count = attempt_count + 1,
             next_attempt_at = ?,
             last_error = ?,
             last_smtp_code = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(nextAttemptAt, errorMessage.slice(0, 1000), smtpCode, nowSec, id);
  }

  markDead(
    id: string,
    errorMessage: string,
    smtpCode: number | null,
    nowSec = Math.floor(Date.now() / 1000),
  ): void {
    this.db
      .prepare(
        `UPDATE messages
         SET status = 'dead',
             attempt_count = attempt_count + 1,
             last_error = ?,
             last_smtp_code = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(errorMessage.slice(0, 1000), smtpCode, nowSec, id);
  }

  /**
   * Expedites all queued retry messages to run immediately (called when downstream recovers
   * or when operator triggers POST /api/v1/queue/flush).
   */
  expediteRetryMessages(nowSec = Math.floor(Date.now() / 1000)): number {
    const res = this.db
      .prepare(
        `UPDATE messages
         SET next_attempt_at = ?, updated_at = ?
         WHERE status = 'retry' AND next_attempt_at > ?`,
      )
      .run(nowSec, nowSec, nowSec);
    return Number(res.changes);
  }

  requeueMessage(id: string, maxAgeSeconds: number, nowSec = Math.floor(Date.now() / 1000)): QueueMessage | null {
    const existing = this.getMessage(id);
    if (!existing) return null;
    if (existing.status === 'delivered') {
      throw new Error('Cannot requeue an already delivered message');
    }
    if (!fs.existsSync(existing.blobPath)) {
      throw new Error('Cannot requeue message because its blob file no longer exists');
    }
    const newExpiresAt = Math.max(existing.expiresAt, nowSec + maxAgeSeconds);
    this.db
      .prepare(
        `UPDATE messages
         SET status = 'pending',
             next_attempt_at = ?,
             expires_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(nowSec, newExpiresAt, nowSec, id);
    return this.getMessage(id);
  }

  deleteDeadMessage(id: string): boolean {
    const existing = this.getMessage(id);
    if (!existing || existing.status !== 'dead') {
      return false;
    }
    const res = this.db.prepare("DELETE FROM messages WHERE id = ? AND status = 'dead'").run(id);
    if (Number(res.changes) > 0) {
      fs.rmSync(existing.blobPath, { force: true });
      return true;
    }
    return false;
  }

  purgeExpiredDelivered(retentionSeconds: number, nowSec = Math.floor(Date.now() / 1000)): number {
    const cutoff = nowSec - retentionSeconds;
    const res = this.db
      .prepare("DELETE FROM messages WHERE status = 'delivered' AND delivered_at IS NOT NULL AND delivered_at < ?")
      .run(cutoff);
    return Number(res.changes);
  }

  getQueueStats(nowSec = Math.floor(Date.now() / 1000)): QueueStats {
    const counts = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt
         FROM messages
         GROUP BY status`,
      )
      .all() as Array<{ status: MessageStatus; cnt: number }>;

    const byStatus: Record<MessageStatus, number> = {
      pending: 0,
      delivering: 0,
      retry: 0,
      delivered: 0,
      dead: 0,
    };
    for (const row of counts) {
      byStatus[row.status] = Number(row.cnt);
    }

    const oldest = this.db
      .prepare(
        `SELECT MIN(created_at) AS oldest_created_at
         FROM messages
         WHERE status IN ('pending', 'retry', 'delivering')`,
      )
      .get() as { oldest_created_at: number | null } | undefined;

    const oldestCreatedAt =
      oldest?.oldest_created_at === null || oldest?.oldest_created_at === undefined
        ? null
        : Number(oldest.oldest_created_at);

    const oldestAgeSeconds = oldestCreatedAt !== null ? Math.max(0, nowSec - oldestCreatedAt) : 0;

    const rcptCountRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM recipients WHERE status != 'suspended_reject'")
      .get() as { cnt: number };

    return {
      pendingCount: byStatus.pending,
      retryCount: byStatus.retry,
      deliveringCount: byStatus.delivering,
      deadCount: byStatus.dead,
      deliveredTotal: byStatus.delivered,
      queuedTotal: byStatus.pending + byStatus.retry + byStatus.delivering,
      oldestPendingCreatedAt: oldestCreatedAt,
      oldestPendingAgeSeconds: oldestAgeSeconds,
      whitelistCount: Number(rcptCountRow.cnt),
      whitelistVersion: this.getWhitelistVersion(),
    };
  }
}
