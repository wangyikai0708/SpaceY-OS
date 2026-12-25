import crypto from 'node:crypto';
import type { EdgeSpoolerConfig } from './config.js';
import type { Logger } from './logger.js';
import type { SpoolStorage } from './storage.js';

export interface AlertPayload {
  event: 'spooler.backlog.firing' | 'spooler.backlog.resolved';
  severity: 'warning' | 'info';
  service: 'spacey-edge-spooler';
  timestamp: string;
  oldestPendingAgeSeconds: number;
  thresholdSeconds: number;
  pendingCount: number;
  retryCount: number;
  deliveringCount: number;
  deadCount: number;
  message: string;
}

export interface BacklogAlerterOptions {
  config: EdgeSpoolerConfig;
  storage: SpoolStorage;
  logger: Logger;
  fetchFn?: typeof fetch;
  nowSecFn?: () => number;
}

export class BacklogAlerter {
  private readonly config: EdgeSpoolerConfig;
  private readonly storage: SpoolStorage;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private readonly nowSecFn: () => number;

  private timer: NodeJS.Timeout | null = null;
  private firing = false;
  private lastFiredSec = 0;

  constructor(opts: BacklogAlerterOptions) {
    this.config = opts.config;
    this.storage = opts.storage;
    this.logger = opts.logger;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.nowSecFn = opts.nowSecFn ?? (() => Math.floor(Date.now() / 1000));
  }

  isAlertActive(): boolean {
    return this.firing;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.evaluateOnce();
    }, this.config.alertCheckIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async evaluateOnce(): Promise<{ state: 'ok' | 'firing' | 'resolved'; sent: boolean }> {
    const nowSec = this.nowSecFn();
    const stats = this.storage.getQueueStats(nowSec);
    const overThreshold =
      stats.queuedTotal > 0 &&
      stats.oldestPendingAgeSeconds >= this.config.alertBacklogThresholdSeconds;

    if (overThreshold) {
      const cooldownElapsed = nowSec - this.lastFiredSec >= this.config.alertCooldownSeconds;
      const shouldSend = !this.firing || cooldownElapsed;
      this.firing = true;

      if (shouldSend) {
        this.lastFiredSec = nowSec;
        const payload: AlertPayload = {
          event: 'spooler.backlog.firing',
          severity: 'warning',
          service: 'spacey-edge-spooler',
          timestamp: new Date(nowSec * 1000).toISOString(),
          oldestPendingAgeSeconds: stats.oldestPendingAgeSeconds,
          thresholdSeconds: this.config.alertBacklogThresholdSeconds,
          pendingCount: stats.pendingCount,
          retryCount: stats.retryCount,
          deliveringCount: stats.deliveringCount,
          deadCount: stats.deadCount,
          message: `SpaceY Edge Spooler 队列积压告警：最老待投递邮件已滞留 ${stats.oldestPendingAgeSeconds}s（阈值 ${this.config.alertBacklogThresholdSeconds}s），当前积压 ${stats.queuedTotal} 封（dead=${stats.deadCount}）。请检查 WireGuard 隧道与树莓派 Stalwart 2525 状态。`,
        };
        const sent = await this.dispatchWebhook(payload);
        return { state: 'firing', sent };
      }
      return { state: 'firing', sent: false };
    }

    if (this.firing) {
      this.firing = false;
      const payload: AlertPayload = {
        event: 'spooler.backlog.resolved',
        severity: 'info',
        service: 'spacey-edge-spooler',
        timestamp: new Date(nowSec * 1000).toISOString(),
        oldestPendingAgeSeconds: stats.oldestPendingAgeSeconds,
        thresholdSeconds: this.config.alertBacklogThresholdSeconds,
        pendingCount: stats.pendingCount,
        retryCount: stats.retryCount,
        deliveringCount: stats.deliveringCount,
        deadCount: stats.deadCount,
        message: 'SpaceY Edge Spooler 队列积压已恢复正常，所有超龄待投递邮件已清空。',
      };
      const sent = await this.dispatchWebhook(payload);
      return { state: 'resolved', sent };
    }

    return { state: 'ok', sent: false };
  }

  private async dispatchWebhook(payload: AlertPayload): Promise<boolean> {
    const webhookUrl = this.config.alertWebhookUrl;
    if (!webhookUrl) {
      this.logger.warn('Queue backlog alert triggered (ALERT_WEBHOOK_URL not configured)', {
        event: payload.event,
        oldestPendingAgeSeconds: payload.oldestPendingAgeSeconds,
      });
      return false;
    }

    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'User-Agent': 'SpaceY-Edge-Spooler/1.0',
    };

    if (this.config.alertWebhookSecret) {
      const sig = crypto
        .createHmac('sha256', this.config.alertWebhookSecret)
        .update(body, 'utf8')
        .digest('hex');
      headers['X-SpaceY-Alert-Signature'] = `sha256=${sig}`;
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        const resp = await this.fetchFn(webhookUrl, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        });
        if (!resp.ok) {
          this.logger.error('Alert webhook returned non-2xx status', {
            status: resp.status,
            event: payload.event,
          });
          return false;
        }
        this.logger.info('Alert webhook dispatched successfully', { event: payload.event });
        return true;
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      this.logger.error('Failed to dispatch alert webhook', {
        event: payload.event,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }
}
