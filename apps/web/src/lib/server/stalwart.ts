import { getServerEnv } from './env';
import { AppError } from './http';

export interface StalwartClientConfig {
  baseUrl: string;
  adminUser: string;
  adminPassword: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface StalwartPrincipal {
  type: 'domain' | 'individual' | 'group' | 'list';
  name: string;
  description?: string;
  emails?: string[];
  roles?: string[];
  quota?: number;
  enabledPermissions?: string[];
  disabledPermissions?: string[];
}

export interface CreateMailboxPrincipalInput {
  address: string;
  displayName: string;
  aliases: string[];
  password: string;
  quotaBytes: number;
}

export interface UpdateMailboxPrincipalInput {
  displayName?: string;
  aliases?: string[];
  primaryAddress: string;
  quotaBytes?: number;
  newPassword?: string;
}

export interface StalwartClient {
  healthCheck(): Promise<boolean>;
  principalExists(name: string): Promise<boolean>;
  ensureDomain(domain: string, description: string): Promise<void>;
  createMailbox(input: CreateMailboxPrincipalInput): Promise<void>;
  updateMailbox(name: string, input: UpdateMailboxPrincipalInput): Promise<void>;
  suspendMailbox(name: string, strategy: 'reject' | 'archive'): Promise<void>;
  restoreMailbox(name: string): Promise<void>;
  deletePrincipal(name: string): Promise<void>;
}

interface StalwartApiEnvelope<T = unknown> {
  data?: T;
  error?: string;
  details?: string;
}

export class HttpStalwartClient implements StalwartClient {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: StalwartClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.authHeader = `Basic ${Buffer.from(`${config.adminUser}:${config.adminPassword}`).toString('base64')}`;
    this.fetchFn = config.fetchFn ?? fetch;
    this.timeoutMs = config.timeoutMs ?? 10_000;
  }

  private async request<T = unknown>(
    method: string,
    pathname: string,
    body?: unknown,
  ): Promise<{ status: number; json: StalwartApiEnvelope<T> }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const resp = await this.fetchFn(`${this.baseUrl}${pathname}`, {
        method,
        headers: {
          Authorization: this.authHeader,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });

      const text = await resp.text();
      let parsed: StalwartApiEnvelope<T> = {};
      if (text.trim()) {
        try {
          parsed = JSON.parse(text) as StalwartApiEnvelope<T>;
        } catch {
          parsed = { error: 'invalidJson', details: text.slice(0, 300) };
        }
      }

      return { status: resp.status, json: parsed };
    } catch (err) {
      throw new AppError(
        502,
        'UPSTREAM_STALWART_ERROR',
        `连接树莓派 Stalwart 管理接口失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async healthCheck(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    try {
      const resp = await this.fetchFn(`${this.baseUrl}/healthz/ready`, {
        signal: controller.signal,
      });
      if (resp.ok) return true;
      const jmapResp = await this.fetchFn(`${this.baseUrl}/.well-known/jmap`, {
        signal: controller.signal,
      });
      return jmapResp.status === 200 || jmapResp.status === 401;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async principalExists(name: string): Promise<boolean> {
    const { status, json } = await this.request(
      'GET',
      `/api/principal/${encodeURIComponent(name)}`,
    );
    // Stalwart v0.15 returns HTTP 200 with {"error":"notFound"} when missing
    if (status === 404 || json.error === 'notFound') {
      return false;
    }
    if (status >= 200 && status < 300 && json.data !== undefined && !json.error) {
      return true;
    }
    throw new AppError(
      502,
      'UPSTREAM_STALWART_ERROR',
      `查询 Stalwart 实体 ${name} 失败（HTTP ${status}）：${json.error ?? json.details ?? 'unknown'}`,
    );
  }

  async ensureDomain(domain: string, description: string): Promise<void> {
    const exists = await this.principalExists(domain);
    if (exists) return;

    const { status, json } = await this.request('POST', '/api/principal', {
      type: 'domain',
      name: domain,
      description,
    });

    if (status >= 200 && status < 300 && !json.error) {
      return;
    }
    if (json.error === 'alreadyExists') {
      return;
    }
    throw new AppError(
      502,
      'UPSTREAM_STALWART_ERROR',
      `在 Stalwart 创建域名 ${domain} 失败：${json.error ?? json.details ?? `HTTP ${status}`}`,
    );
  }

  async createMailbox(input: CreateMailboxPrincipalInput): Promise<void> {
    const emails = Array.from(
      new Set([input.address.toLowerCase(), ...input.aliases.map((a) => a.toLowerCase())]),
    );

    const { status, json } = await this.request('POST', '/api/principal', {
      type: 'individual',
      name: input.address.toLowerCase(),
      description: input.displayName,
      emails,
      roles: ['user'],
      secrets: [input.password],
      quota: input.quotaBytes,
    });

    if (status >= 200 && status < 300 && !json.error) {
      return;
    }
    if (json.error === 'alreadyExists') {
      throw new AppError(409, 'MAILBOX_ALREADY_EXISTS', `Stalwart 中已存在邮箱 ${input.address}`);
    }
    throw new AppError(
      502,
      'UPSTREAM_STALWART_ERROR',
      `在 Stalwart 创建邮箱 ${input.address} 失败：${json.error ?? json.details ?? `HTTP ${status}`}`,
    );
  }

  async updateMailbox(name: string, input: UpdateMailboxPrincipalInput): Promise<void> {
    const patches: Array<{ action: 'set'; field: string; value: unknown }> = [];

    if (input.displayName !== undefined) {
      patches.push({ action: 'set', field: 'description', value: input.displayName });
    }
    if (input.aliases !== undefined) {
      const emails = Array.from(
        new Set([input.primaryAddress.toLowerCase(), ...input.aliases.map((a) => a.toLowerCase())]),
      );
      patches.push({ action: 'set', field: 'emails', value: emails });
    }
    if (input.quotaBytes !== undefined) {
      patches.push({ action: 'set', field: 'quota', value: input.quotaBytes });
    }
    if (input.newPassword !== undefined && input.newPassword.length > 0) {
      patches.push({ action: 'set', field: 'secrets', value: [input.newPassword] });
    }

    if (patches.length === 0) return;

    const { status, json } = await this.request(
      'PATCH',
      `/api/principal/${encodeURIComponent(name)}`,
      patches,
    );

    if (status >= 200 && status < 300 && !json.error) {
      return;
    }
    throw new AppError(
      502,
      'UPSTREAM_STALWART_ERROR',
      `更新 Stalwart 邮箱 ${name} 失败：${json.error ?? json.details ?? `HTTP ${status}`}`,
    );
  }

  async suspendMailbox(name: string, strategy: 'reject' | 'archive'): Promise<void> {
    // Reject strategy revokes user role & authentication permissions;
    // Archive strategy revokes SMTP submission/sending while preserving read-only mailbox data.
    const patches =
      strategy === 'reject'
        ? [
            { action: 'set', field: 'roles', value: [] },
            {
              action: 'set',
              field: 'disabledPermissions',
              value: ['authenticate', 'smtp-send', 'jmap-email-submission'],
            },
          ]
        : [
            { action: 'set', field: 'roles', value: ['user'] },
            {
              action: 'set',
              field: 'disabledPermissions',
              value: ['smtp-send', 'jmap-email-submission'],
            },
          ];

    const { status, json } = await this.request(
      'PATCH',
      `/api/principal/${encodeURIComponent(name)}`,
      patches,
    );

    if (status >= 200 && status < 300 && !json.error) {
      return;
    }
    throw new AppError(
      502,
      'UPSTREAM_STALWART_ERROR',
      `更新 Stalwart 邮箱停用策略失败（${name}）：${json.error ?? json.details ?? `HTTP ${status}`}`,
    );
  }

  async restoreMailbox(name: string): Promise<void> {
    const patches = [
      { action: 'set', field: 'roles', value: ['user'] },
      { action: 'set', field: 'disabledPermissions', value: [] },
    ];

    const { status, json } = await this.request(
      'PATCH',
      `/api/principal/${encodeURIComponent(name)}`,
      patches,
    );

    if (status >= 200 && status < 300 && !json.error) {
      return;
    }
    throw new AppError(
      502,
      'UPSTREAM_STALWART_ERROR',
      `恢复 Stalwart 邮箱 ${name} 失败：${json.error ?? json.details ?? `HTTP ${status}`}`,
    );
  }

  async deletePrincipal(name: string): Promise<void> {
    const { status, json } = await this.request(
      'DELETE',
      `/api/principal/${encodeURIComponent(name)}`,
    );

    if (status === 404 || json.error === 'notFound') {
      return;
    }
    if (status >= 200 && status < 300 && !json.error) {
      return;
    }
    throw new AppError(
      502,
      'UPSTREAM_STALWART_ERROR',
      `删除 Stalwart 实体 ${name} 失败：${json.error ?? json.details ?? `HTTP ${status}`}`,
    );
  }
}

export function createStalwartClient(): StalwartClient {
  const env = getServerEnv();
  return new HttpStalwartClient({
    baseUrl: env.stalwartApiUrl,
    adminUser: env.stalwartAdminUser,
    adminPassword: env.stalwartAdminPassword,
  });
}
