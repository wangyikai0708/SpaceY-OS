import type { EdgeSpoolerConfig } from './config.js';
import type { Logger } from './logger.js';
import type { RecipientRecord } from './storage.js';

export interface KvSyncReport {
  enabled: boolean;
  synced: boolean;
  error?: string;
}

const KV_KEY_PREFIX = 'rcpt:';

export class CloudflareKvSyncer {
  private readonly accountId?: string;
  private readonly namespaceId?: string;
  private readonly apiToken?: string;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;

  constructor(config: EdgeSpoolerConfig, logger: Logger, fetchFn: typeof fetch = fetch) {
    this.accountId = config.cfAccountId;
    this.namespaceId = config.cfKvNamespaceId;
    this.apiToken = config.cfApiToken;
    this.logger = logger;
    this.fetchFn = fetchFn;
  }

  isEnabled(): boolean {
    return Boolean(this.accountId && this.namespaceId && this.apiToken);
  }

  async syncUpserts(records: RecipientRecord[]): Promise<KvSyncReport> {
    if (!this.isEnabled() || records.length === 0) {
      return { enabled: this.isEnabled(), synced: false };
    }

    const bulkPayload = records.map((rec) => ({
      key: `${KV_KEY_PREFIX}${rec.address}`,
      value: JSON.stringify({ status: rec.status, updatedAt: rec.updatedAt }),
    }));

    return this.callBulkApi('PUT', bulkPayload);
  }

  async syncDeletes(addresses: string[]): Promise<KvSyncReport> {
    if (!this.isEnabled() || addresses.length === 0) {
      return { enabled: this.isEnabled(), synced: false };
    }
    const keys = addresses.map((addr) => `${KV_KEY_PREFIX}${addr}`);
    return this.callBulkApi('DELETE', keys);
  }

  async syncFullReplace(
    previousAddresses: string[],
    nextRecords: RecipientRecord[],
  ): Promise<KvSyncReport> {
    if (!this.isEnabled()) {
      return { enabled: false, synced: false };
    }
    const nextSet = new Set(nextRecords.map((r) => r.address));
    const removed = previousAddresses.filter((addr) => !nextSet.has(addr));

    if (removed.length > 0) {
      const delRes = await this.syncDeletes(removed);
      if (!delRes.synced) return delRes;
    }
    if (nextRecords.length > 0) {
      return this.syncUpserts(nextRecords);
    }
    return { enabled: true, synced: true };
  }

  private async callBulkApi(method: 'PUT' | 'DELETE', payload: unknown): Promise<KvSyncReport> {
    const url = `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/storage/kv/namespaces/${this.namespaceId}/bulk`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const resp = await this.fetchFn(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (!resp.ok) {
          const text = await resp.text().catch(() => '');
          const error = `Cloudflare KV bulk ${method} failed (${resp.status}): ${text.slice(0, 200)}`;
          this.logger.warn(error);
          return { enabled: true, synced: false, error };
        }
        return { enabled: true, synced: true };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.warn('Cloudflare KV sync error', { method, error });
      return { enabled: true, synced: false, error };
    }
  }
}
