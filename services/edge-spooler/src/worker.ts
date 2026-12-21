import type { EdgeSpoolerConfig } from './config.js';
import type { Logger } from './logger.js';
import {
  deliverViaSmtp,
  SmtpDeliveryError,
  type SmtpDeliveryOptions,
  type SmtpDeliveryResult,
} from './smtp-client.js';
import type { QueueMessage, SpoolStorage } from './storage.js';

export type DeliverFn = (opts: SmtpDeliveryOptions) => Promise<SmtpDeliveryResult>;

export interface DeliveryWorkerOptions {
  config: EdgeSpoolerConfig;
  storage: SpoolStorage;
  logger: Logger;
  deliverFn?: DeliverFn;
  nowSecFn?: () => number;
  enableJitter?: boolean;
}

export function computeBackoffSeconds(
  attemptNumberAfterFailure: number,
  schedule: number[],
  enableJitter = true,
  randFn: () => number = Math.random,
): number {
  const index = Math.min(Math.max(0, attemptNumberAfterFailure - 1), schedule.length - 1);
  const base = schedule[index] ?? 1800;
  if (!enableJitter) {
    return base;
  }
  // ±10% bounded jitter to prevent thundering herd
  const jitterFactor = 0.9 + randFn() * 0.2;
  return Math.max(1, Math.round(base * jitterFactor));
}

export class DeliveryWorker {
  private readonly config: EdgeSpoolerConfig;
  private readonly storage: SpoolStorage;
  private readonly logger: Logger;
  private readonly deliverFn: DeliverFn;
  private readonly nowSecFn: () => number;
  private readonly enableJitter: boolean;

  private timer: NodeJS.Timeout | null = null;
  private notifyImmediate: NodeJS.Immediate | null = null;
  private running = false;
  private activeDeliveries = 0;
  private downstreamDegraded = false;
  private lastPurgeSec = 0;
  private drainPromise: Promise<void> | null = null;

  constructor(opts: DeliveryWorkerOptions) {
    this.config = opts.config;
    this.storage = opts.storage;
    this.logger = opts.logger;
    this.deliverFn = opts.deliverFn ?? deliverViaSmtp;
    this.nowSecFn = opts.nowSecFn ?? (() => Math.floor(Date.now() / 1000));
    this.enableJitter = opts.enableJitter ?? true;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.triggerPoll();
    }, this.config.deliveryPollIntervalMs);
    this.timer.unref();
    void this.triggerPoll();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.notifyImmediate) {
      clearImmediate(this.notifyImmediate);
      this.notifyImmediate = null;
    }
    if (this.drainPromise) {
      await this.drainPromise;
    }
  }

  /**
   * Wakes up the worker immediately (e.g. right after a new email is enqueued or flush is requested).
   */
  notify(): void {
    if (!this.running || this.notifyImmediate) return;
    this.notifyImmediate = setImmediate(() => {
      this.notifyImmediate = null;
      void this.triggerPoll();
    });
  }

  /**
   * Waits for any in-flight delivery cycle and processes all currently due messages until idle.
   */
  async drainDue(): Promise<void> {
    if (this.notifyImmediate) {
      clearImmediate(this.notifyImmediate);
      this.notifyImmediate = null;
    }
    if (this.drainPromise) {
      await this.drainPromise;
    }
    while (true) {
      const processed = await this.processDueOnce();
      if (processed === 0) {
        if (this.drainPromise) {
          await this.drainPromise;
        }
        break;
      }
    }
    if (this.notifyImmediate) {
      clearImmediate(this.notifyImmediate);
      this.notifyImmediate = null;
      await this.drainDue();
    }
  }

  /**
   * Executes one synchronous poll/delivery wave (also directly callable in tests).
   */
  async processDueOnce(): Promise<number> {
    const nowSec = this.nowSecFn();
    if (nowSec - this.lastPurgeSec >= 3600) {
      this.lastPurgeSec = nowSec;
      const purged = this.storage.purgeExpiredDelivered(this.config.deliveredRetentionSeconds, nowSec);
      if (purged > 0) {
        this.logger.info('Purged expired delivered message records', { purged });
      }
    }

    const availableSlots = Math.max(0, this.config.deliveryConcurrency - this.activeDeliveries);
    if (availableSlots === 0) {
      return 0;
    }

    const claimed = this.storage.claimDueMessages(availableSlots, nowSec);
    if (claimed.length === 0) {
      return 0;
    }

    this.activeDeliveries += claimed.length;
    try {
      await Promise.all(claimed.map((msg) => this.deliverSingle(msg)));
    } finally {
      this.activeDeliveries -= claimed.length;
    }

    return claimed.length;
  }

  private async triggerPoll(): Promise<void> {
    if (this.drainPromise) {
      return this.drainPromise;
    }
    this.drainPromise = (async () => {
      try {
        while (this.running) {
          const processed = await this.processDueOnce();
          if (processed === 0) {
            break;
          }
        }
      } catch (err) {
        this.logger.error('Unexpected error in delivery worker loop', {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.drainPromise = null;
      }
    })();
    return this.drainPromise;
  }

  private async deliverSingle(msg: QueueMessage): Promise<void> {
    const nowSec = this.nowSecFn();

    if (nowSec >= msg.expiresAt) {
      this.storage.markDead(
        msg.id,
        `Message exceeded maximum queue retention age (${this.config.queueMaxAgeSeconds}s)`,
        msg.lastSmtpCode,
        nowSec,
      );
      this.logger.error('Message expired and moved to dead letter queue', {
        id: msg.id,
        to: msg.envelopeTo,
        attempts: msg.attemptCount + 1,
      });
      return;
    }

    try {
      const result = await this.deliverFn({
        host: this.config.smtpHost,
        port: this.config.smtpPort,
        heloDomain: this.config.smtpHeloDomain,
        startTls: this.config.smtpStartTls,
        tlsRejectUnauthorized: this.config.smtpTlsRejectUnauthorized,
        connectTimeoutMs: this.config.smtpConnectTimeoutMs,
        commandTimeoutMs: this.config.smtpCommandTimeoutMs,
        envelopeFrom: msg.envelopeFrom,
        envelopeTo: msg.envelopeTo,
        blobPath: msg.blobPath,
      });

      const doneSec = this.nowSecFn();
      this.storage.markDelivered(msg.id, doneSec);
      this.logger.info('Delivered message to downstream Stalwart SMTP', {
        id: msg.id,
        to: msg.envelopeTo,
        sizeBytes: msg.sizeBytes,
        attempts: msg.attemptCount + 1,
        smtpCode: result.code,
      });

      if (this.downstreamDegraded) {
        this.downstreamDegraded = false;
        const expedited = this.storage.expediteRetryMessages(doneSec);
        if (expedited > 0) {
          this.logger.info('Downstream SMTP recovered; expedited queued retry messages', {
            expedited,
          });
          this.notify();
        }
      }
    } catch (err) {
      const failSec = this.nowSecFn();
      const smtpErr =
        err instanceof SmtpDeliveryError
          ? err
          : new SmtpDeliveryError(err instanceof Error ? err.message : String(err), {
              permanent: false,
            });

      if (smtpErr.permanent) {
        this.storage.markDead(msg.id, smtpErr.message, smtpErr.smtpCode, failSec);
        this.logger.error('Permanent SMTP failure; message moved to dead letter queue', {
          id: msg.id,
          to: msg.envelopeTo,
          smtpCode: smtpErr.smtpCode,
          error: smtpErr.message,
        });
        return;
      }

      this.downstreamDegraded = true;
      const nextAttemptNumber = msg.attemptCount + 1;
      const delaySec = computeBackoffSeconds(
        nextAttemptNumber,
        this.config.retryBackoffSeconds,
        this.enableJitter,
      );
      const nextAttemptAt = failSec + delaySec;

      if (nextAttemptAt > msg.expiresAt) {
        this.storage.markDead(
          msg.id,
          `Max queue retention (${this.config.queueMaxAgeSeconds}s) exceeded after transient error: ${smtpErr.message}`,
          smtpErr.smtpCode,
          failSec,
        );
        this.logger.error('Message cannot be retried before 72h expiry; moved to dead letter queue', {
          id: msg.id,
          to: msg.envelopeTo,
          attempts: nextAttemptNumber,
          error: smtpErr.message,
        });
        return;
      }

      this.storage.markRetry(msg.id, nextAttemptAt, smtpErr.message, smtpErr.smtpCode, failSec);
      this.logger.warn('Transient SMTP failure; scheduled retry with backoff', {
        id: msg.id,
        to: msg.envelopeTo,
        attempt: nextAttemptNumber,
        delaySec,
        smtpCode: smtpErr.smtpCode,
        error: smtpErr.message,
      });
    }
  }
}
