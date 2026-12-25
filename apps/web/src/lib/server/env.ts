// Server-only environment configuration loader.
// NEVER import this module from any client component.

export interface ServerEnv {
  nodeEnv: 'development' | 'production' | 'test';
  databaseUrl: string;
  sessionSecret: string;
  sessionCookieName: string;
  sessionTtlSeconds: number;
  cookieSecure: boolean;
  appOrigin: string | null;
  mfaEnforceAdmin: boolean;
  mfaIssuer: string;
  stalwartApiUrl: string;
  stalwartAdminUser: string;
  stalwartAdminPassword: string;
  stalwartJmapMode: 'live' | 'mock';
  stalwartJmapAuthMode: 'master_user' | 'admin_basic';
  stalwartJmapMasterUser: string;
  stalwartJmapMasterPassword: string;
  mailMaxAttachmentBytes: number;
  mailSseHeartbeatMs: number;
  edgeSpoolerAdminUrl: string;
  edgeSpoolerAdminToken: string;
  defaultMxHosts: string[];
  sesRegion: string;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  const v = value.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  return fallback;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

export function getServerEnv(): ServerEnv {
  const nodeEnv =
    process.env.NODE_ENV === 'production'
      ? 'production'
      : process.env.NODE_ENV === 'test'
        ? 'test'
        : 'development';

  const sessionSecret =
    process.env.SESSION_SECRET ??
    (nodeEnv === 'production' ? '' : 'dev-only-insecure-session-secret-change-me-32b');

  if (nodeEnv === 'production' && (!sessionSecret || sessionSecret.length < 32)) {
    throw new Error('SESSION_SECRET must be set to a random string of at least 32 characters in production');
  }

  const rawMx = (
    process.env.DEFAULT_EXPECTED_MX_HOSTS ??
    'route1.mx.cloudflare.net,route2.mx.cloudflare.net,route3.mx.cloudflare.net'
  )
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return {
    nodeEnv,
    databaseUrl:
      process.env.DATABASE_URL ?? 'postgresql://spacey_bff:spacey_bff@127.0.0.1:5432/spacey_bff',
    sessionSecret,
    sessionCookieName: process.env.SESSION_COOKIE_NAME ?? 'spacey_session',
    sessionTtlSeconds: parsePositiveInt(process.env.SESSION_TTL_SECONDS, 60 * 60 * 24 * 7),
    cookieSecure: parseBoolean(process.env.COOKIE_SECURE, nodeEnv === 'production'),
    appOrigin: process.env.APP_ORIGIN?.trim() || null,
    mfaEnforceAdmin: parseBoolean(process.env.MFA_ENFORCE_ADMIN, true),
    mfaIssuer: process.env.MFA_ISSUER?.trim() || 'SpaceY Mail',
    stalwartApiUrl: (process.env.STALWART_API_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, ''),
    stalwartAdminUser: process.env.STALWART_ADMIN_USER ?? 'admin',
    stalwartAdminPassword: process.env.STALWART_ADMIN_PASSWORD ?? '',
    stalwartJmapMode:
      process.env.STALWART_JMAP_MODE?.trim().toLowerCase() === 'mock' ? 'mock' : 'live',
    stalwartJmapAuthMode:
      process.env.STALWART_JMAP_AUTH_MODE?.trim().toLowerCase() === 'admin_basic'
        ? 'admin_basic'
        : 'master_user',
    stalwartJmapMasterUser:
      process.env.STALWART_JMAP_MASTER_USER?.trim() || process.env.STALWART_ADMIN_USER || 'admin',
    stalwartJmapMasterPassword:
      process.env.STALWART_JMAP_MASTER_PASSWORD ?? process.env.STALWART_ADMIN_PASSWORD ?? '',
    mailMaxAttachmentBytes: parsePositiveInt(
      process.env.MAIL_MAX_ATTACHMENT_BYTES,
      25 * 1024 * 1024,
    ),
    mailSseHeartbeatMs: parsePositiveInt(process.env.MAIL_SSE_HEARTBEAT_MS, 25_000),
    edgeSpoolerAdminUrl: (
      process.env.EDGE_SPOOLER_ADMIN_URL ?? 'http://10.8.0.1:8086'
    ).replace(/\/+$/, ''),
    edgeSpoolerAdminToken: process.env.EDGE_SPOOLER_ADMIN_TOKEN ?? '',
    defaultMxHosts: rawMx,
    sesRegion: process.env.AWS_SES_REGION?.trim() || 'us-east-1',
  };
}
