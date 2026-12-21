import path from 'node:path';
import type { LogLevel } from './logger.js';

export type StartTlsMode = 'auto' | 'required' | 'off';

export interface EdgeSpoolerConfig {
  ingestHost: string;
  ingestPort: number;
  adminHost: string;
  adminPort: number;
  hmacSecret: string;
  hmacSecretPrevious?: string;
  hmacMaxSkewSeconds: number;
  allowUnsignedPayload: boolean;
  adminApiToken: string;
  spoolDataDir: string;
  maxMessageBytes: number;
  allowSubaddressing: boolean;
  bootstrapRecipients: string[];
  rateLimitPerIpRpm: number;
  rateLimitGlobalRpm: number;
  smtpHost: string;
  smtpPort: number;
  smtpHeloDomain: string;
  smtpStartTls: StartTlsMode;
  smtpTlsRejectUnauthorized: boolean;
  smtpConnectTimeoutMs: number;
  smtpCommandTimeoutMs: number;
  deliveryPollIntervalMs: number;
  deliveryConcurrency: number;
  retryBackoffSeconds: number[];
  queueMaxAgeSeconds: number;
  deliveredRetentionSeconds: number;
  alertBacklogThresholdSeconds: number;
  alertCheckIntervalMs: number;
  alertCooldownSeconds: number;
  alertWebhookUrl?: string;
  alertWebhookSecret?: string;
  cfAccountId?: string;
  cfKvNamespaceId?: string;
  cfApiToken?: string;
  logLevel: LogLevel;
}

const PLACEHOLDER_PREFIX = 'REPLACE_WITH_';

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid positive integer for ${name}: ${raw}`);
  }
  return n;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid non-negative integer for ${name}: ${raw}`);
  }
  return n;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

function parseBackoffList(raw: string | undefined): number[] {
  if (!raw || raw.trim() === '') {
    return [30, 120, 600, 1800];
  }
  const values = raw
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (values.length === 0) {
    throw new Error(`RETRY_BACKOFF_SECONDS must contain at least one positive number: ${raw}`);
  }
  return values;
}

function parseRecipients(raw: string | undefined): string[] {
  if (!raw || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

function requireSecret(raw: string | undefined, name: string): string {
  const value = raw?.trim() ?? '';
  if (!value || value.startsWith(PLACEHOLDER_PREFIX)) {
    throw new Error(`${name} must be configured with a real secret (refusing placeholder or empty value)`);
  }
  if (value.length < 16) {
    throw new Error(`${name} must be at least 16 characters long`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EdgeSpoolerConfig {
  const hmacSecret = requireSecret(env.EDGE_HMAC_SECRET, 'EDGE_HMAC_SECRET');
  const adminApiToken = requireSecret(env.ADMIN_API_TOKEN, 'ADMIN_API_TOKEN');

  const hmacSecretPreviousRaw = env.EDGE_HMAC_SECRET_PREVIOUS?.trim();
  const hmacSecretPrevious =
    hmacSecretPreviousRaw && !hmacSecretPreviousRaw.startsWith(PLACEHOLDER_PREFIX)
      ? hmacSecretPreviousRaw
      : undefined;

  const startTlsRaw = (env.SMTP_STARTTLS ?? 'auto').trim().toLowerCase();
  if (startTlsRaw !== 'auto' && startTlsRaw !== 'required' && startTlsRaw !== 'off') {
    throw new Error(`Invalid SMTP_STARTTLS mode: ${startTlsRaw}`);
  }

  const logLevelRaw = (env.LOG_LEVEL ?? 'info').trim().toLowerCase();
  if (logLevelRaw !== 'debug' && logLevelRaw !== 'info' && logLevelRaw !== 'warn' && logLevelRaw !== 'error') {
    throw new Error(`Invalid LOG_LEVEL: ${logLevelRaw}`);
  }

  const ingestHost = (env.INGEST_HOST ?? '127.0.0.1').trim();
  const ingestPort = parseNonNegativeInt(env.INGEST_PORT, 8085, 'INGEST_PORT');

  const adminHost = (env.ADMIN_HOST ?? '').trim();
  const adminPort = parseNonNegativeInt(env.ADMIN_PORT, 8086, 'ADMIN_PORT');

  return {
    ingestHost,
    ingestPort,
    adminHost,
    adminPort,
    hmacSecret,
    hmacSecretPrevious,
    hmacMaxSkewSeconds: parsePositiveInt(env.HMAC_MAX_SKEW_SECONDS, 300, 'HMAC_MAX_SKEW_SECONDS'),
    allowUnsignedPayload: parseBool(env.ALLOW_UNSIGNED_PAYLOAD, true),
    adminApiToken,
    spoolDataDir: path.resolve(env.SPOOL_DATA_DIR?.trim() || './data'),
    maxMessageBytes: parsePositiveInt(env.MAX_MESSAGE_BYTES, 26_214_400, 'MAX_MESSAGE_BYTES'),
    allowSubaddressing: parseBool(env.ALLOW_SUBADDRESSING, true),
    bootstrapRecipients: parseRecipients(env.BOOTSTRAP_RECIPIENTS),
    rateLimitPerIpRpm: parsePositiveInt(env.RATE_LIMIT_PER_IP_RPM, 120, 'RATE_LIMIT_PER_IP_RPM'),
    rateLimitGlobalRpm: parsePositiveInt(env.RATE_LIMIT_GLOBAL_RPM, 600, 'RATE_LIMIT_GLOBAL_RPM'),
    smtpHost: (env.SMTP_HOST ?? '10.8.0.2').trim(),
    smtpPort: parsePositiveInt(env.SMTP_PORT, 2525, 'SMTP_PORT'),
    smtpHeloDomain: (env.SMTP_HELO_DOMAIN ?? 'ingest.skotor.com').trim(),
    smtpStartTls: startTlsRaw,
    smtpTlsRejectUnauthorized: parseBool(env.SMTP_TLS_REJECT_UNAUTHORIZED, true),
    smtpConnectTimeoutMs: parsePositiveInt(env.SMTP_CONNECT_TIMEOUT_MS, 10_000, 'SMTP_CONNECT_TIMEOUT_MS'),
    smtpCommandTimeoutMs: parsePositiveInt(env.SMTP_COMMAND_TIMEOUT_MS, 30_000, 'SMTP_COMMAND_TIMEOUT_MS'),
    deliveryPollIntervalMs: parsePositiveInt(env.DELIVERY_POLL_INTERVAL_MS, 5_000, 'DELIVERY_POLL_INTERVAL_MS'),
    deliveryConcurrency: parsePositiveInt(env.DELIVERY_CONCURRENCY, 2, 'DELIVERY_CONCURRENCY'),
    retryBackoffSeconds: parseBackoffList(env.RETRY_BACKOFF_SECONDS),
    queueMaxAgeSeconds: parsePositiveInt(env.QUEUE_MAX_AGE_SECONDS, 259_200, 'QUEUE_MAX_AGE_SECONDS'),
    deliveredRetentionSeconds: parsePositiveInt(
      env.DELIVERED_RETENTION_SECONDS,
      604_800,
      'DELIVERED_RETENTION_SECONDS',
    ),
    alertBacklogThresholdSeconds: parsePositiveInt(
      env.ALERT_BACKLOG_THRESHOLD_SECONDS,
      900,
      'ALERT_BACKLOG_THRESHOLD_SECONDS',
    ),
    alertCheckIntervalMs: parsePositiveInt(env.ALERT_CHECK_INTERVAL_MS, 30_000, 'ALERT_CHECK_INTERVAL_MS'),
    alertCooldownSeconds: parsePositiveInt(env.ALERT_COOLDOWN_SECONDS, 1_800, 'ALERT_COOLDOWN_SECONDS'),
    alertWebhookUrl: env.ALERT_WEBHOOK_URL?.trim() || undefined,
    alertWebhookSecret: env.ALERT_WEBHOOK_SECRET?.trim() || undefined,
    cfAccountId: env.CF_ACCOUNT_ID?.trim() || undefined,
    cfKvNamespaceId: env.CF_KV_NAMESPACE_ID?.trim() || undefined,
    cfApiToken: env.CF_API_TOKEN?.trim() || undefined,
    logLevel: logLevelRaw,
  };
}
