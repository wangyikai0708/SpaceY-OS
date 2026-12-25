import type { MailboxStatus, SpoolerQueueStats } from '@/lib/contracts';
import { getServerEnv } from './env';

export interface SpoolerWhitelistEntry {
  address: string;
  status: MailboxStatus;
}

export interface SpoolerWhitelistResponse {
  version: number;
  count: number;
  recipients: Array<{
    address: string;
    domain: string;
    status: MailboxStatus;
    updatedAt: number;
  }>;
}

export interface SpoolerMutationResponse {
  version: number;
  count?: number;
  upserted?: unknown[];
  deleted?: string[];
  kvSync?: {
    enabled: boolean;
    synced: boolean;
    error?: string;
  };
}

export interface SpoolerClient {
  getWhitelist(): Promise<SpoolerWhitelistResponse>;
  replaceWhitelist(recipients: SpoolerWhitelistEntry[]): Promise<SpoolerMutationResponse>;
  upsertEntries(entries: SpoolerWhitelistEntry[]): Promise<SpoolerMutationResponse>;
  deleteEntries(addresses: string[]): Promise<SpoolerMutationResponse>;
  getQueueStats(): Promise<SpoolerQueueStats>;
  flushQueue(): Promise<{ expedited: number }>;
}

export interface SpoolerClientConfig {
  baseUrl: string;
  adminToken: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export class EdgeSpoolerError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = 'EdgeSpoolerError';
    this.status = status;
    this.code = code;
  }
}

export class HttpSpoolerClient implements SpoolerClient {
  private readonly baseUrl: string;
  private readonly adminToken: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: SpoolerClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.adminToken = config.adminToken;
    this.fetchFn = config.fetchFn ?? fetch;
    this.timeoutMs = config.timeoutMs ?? 8_000;
  }

  private async request<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const resp = await this.fetchFn(`${this.baseUrl}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.adminToken}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });

      const text = await resp.text();
      let parsed: { data?: T; error?: { code?: string; message?: string } } = {};
      if (text.trim()) {
        try {
          parsed = JSON.parse(text) as { data?: T; error?: { code?: string; message?: string } };
        } catch {
          throw new EdgeSpoolerError(
            `Edge Spooler 返回非 JSON 响应（HTTP ${resp.status}）`,
            resp.status,
          );
        }
      }

      if (!resp.ok) {
        throw new EdgeSpoolerError(
          parsed.error?.message || `Edge Spooler 请求失败（HTTP ${resp.status}）`,
          resp.status,
          parsed.error?.code,
        );
      }

      if (parsed.data === undefined) {
        throw new EdgeSpoolerError(`Edge Spooler 响应缺少 data 字段（HTTP ${resp.status}）`, resp.status);
      }

      return parsed.data;
    } catch (err) {
      if (err instanceof EdgeSpoolerError) throw err;
      throw new EdgeSpoolerError(
        `无法连接 VPS Edge Spooler（${this.baseUrl}）：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  getWhitelist(): Promise<SpoolerWhitelistResponse> {
    return this.request<SpoolerWhitelistResponse>('GET', '/api/v1/whitelist');
  }

  replaceWhitelist(recipients: SpoolerWhitelistEntry[]): Promise<SpoolerMutationResponse> {
    return this.request<SpoolerMutationResponse>('PUT', '/api/v1/whitelist', { recipients });
  }

  upsertEntries(entries: SpoolerWhitelistEntry[]): Promise<SpoolerMutationResponse> {
    if (entries.length === 0) {
      return Promise.resolve({ version: 0, upserted: [] });
    }
    return this.request<SpoolerMutationResponse>('POST', '/api/v1/whitelist/entries', { entries });
  }

  deleteEntries(addresses: string[]): Promise<SpoolerMutationResponse> {
    if (addresses.length === 0) {
      return Promise.resolve({ version: 0, deleted: [] });
    }
    return this.request<SpoolerMutationResponse>('DELETE', '/api/v1/whitelist/entries', {
      addresses,
    });
  }

  getQueueStats(): Promise<SpoolerQueueStats> {
    return this.request<SpoolerQueueStats>('GET', '/api/v1/queue/stats');
  }

  flushQueue(): Promise<{ expedited: number }> {
    return this.request<{ expedited: number }>('POST', '/api/v1/queue/flush');
  }
}

export function createSpoolerClient(): SpoolerClient {
  const env = getServerEnv();
  return new HttpSpoolerClient({
    baseUrl: env.edgeSpoolerAdminUrl,
    adminToken: env.edgeSpoolerAdminToken,
  });
}
