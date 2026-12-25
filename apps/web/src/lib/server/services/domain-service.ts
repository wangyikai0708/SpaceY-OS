import { z } from 'zod';
import type {
  DnsHealthLevel,
  DnsRecordCheck,
  DomainItem,
  OutboundChannel,
} from '@/lib/contracts';
import { recordAuditLog } from '@/lib/server/audit';
import type { DbRunner } from '@/lib/server/db';
import { query } from '@/lib/server/db';
import {
  buildRecommendedDnsRecords,
  defaultDnsResolver,
  inspectDomainDns,
  type DnsResolver,
} from '@/lib/server/dns-inspector';
import { getServerEnv } from '@/lib/server/env';
import { AppError } from '@/lib/server/http';
import { createStalwartClient, type StalwartClient } from '@/lib/server/stalwart';

const DOMAIN_REGEX = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const createDomainSchema = z.object({
  name: z
    .string()
    .trim()
    .toLowerCase()
    .regex(DOMAIN_REGEX, '请输入合法的域名格式（如 brandA.com）'),
  brandName: z.string().trim().min(1, '请输入品牌显示名称').max(64),
  badgeColor: z.string().trim().min(1).max(32).default('violet'),
  logoUrl: z.string().trim().max(512).nullable().optional(),
  notes: z.string().trim().max(500).default(''),
  defaultQuotaBytes: z.number().int().min(0).default(2 * 1024 * 1024 * 1024),
  defaultSignatureHtml: z.string().max(10_000).default(''),
  outboundChannel: z.enum(['aws_ses_daily', 'resend_mvp']).default('aws_ses_daily'),
  dkimSelector: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9._-]{1,63}$/, 'DKIM Selector 格式无效')
    .default('s1'),
  dkimPublicKey: z.string().trim().max(2048).default(''),
  mailFromSubdomain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]{1,63}$/, 'MAIL FROM 子域前缀格式无效')
    .default('mail'),
});

export const updateDomainSchema = z.object({
  brandName: z.string().trim().min(1).max(64).optional(),
  badgeColor: z.string().trim().min(1).max(32).optional(),
  logoUrl: z.string().trim().max(512).nullable().optional(),
  notes: z.string().trim().max(500).optional(),
  defaultQuotaBytes: z.number().int().min(0).optional(),
  defaultSignatureHtml: z.string().max(10_000).optional(),
  outboundChannel: z.enum(['aws_ses_daily', 'resend_mvp']).optional(),
  dkimSelector: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9._-]{1,63}$/)
    .optional(),
  dkimPublicKey: z.string().trim().max(2048).optional(),
  mailFromSubdomain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]{1,63}$/)
    .optional(),
  sendingEnabled: z.boolean().optional(),
});

interface DomainRow {
  id: string;
  name: string;
  brand_name: string;
  badge_color: string;
  logo_url: string | null;
  notes: string;
  default_quota_bytes: string | number;
  default_signature_html: string;
  outbound_channel: OutboundChannel;
  dns_health: DnsHealthLevel;
  sending_enabled: boolean;
  dkim_selector: string;
  dkim_public_key: string;
  mail_from_subdomain: string;
  expected_mx_hosts: string[] | null;
  dns_records_snapshot: DnsRecordCheck[] | null;
  last_checked_at: Date | string | null;
  created_at: Date | string;
  mailbox_count?: string | number;
}

function mapDomainRow(row: DomainRow): DomainItem {
  const records =
    Array.isArray(row.dns_records_snapshot) && row.dns_records_snapshot.length > 0
      ? row.dns_records_snapshot
      : buildRecommendedDnsRecords({
          domain: row.name,
          outboundChannel: row.outbound_channel,
          expectedMxHosts: row.expected_mx_hosts ?? [],
          dkimSelector: row.dkim_selector,
          dkimPublicKey: row.dkim_public_key,
          mailFromSubdomain: row.mail_from_subdomain,
        });

  return {
    id: row.id,
    name: row.name,
    brandName: row.brand_name,
    badgeColor: row.badge_color,
    logoUrl: row.logo_url,
    notes: row.notes,
    defaultQuotaBytes: Number(row.default_quota_bytes),
    defaultSignatureHtml: row.default_signature_html,
    dkimSelector: row.dkim_selector,
    mailFromSubdomain: row.mail_from_subdomain,
    outboundChannel: row.outbound_channel,
    dnsHealth: row.dns_health,
    sendingEnabled: row.dns_health === 'red' ? false : row.sending_enabled,
    mailboxCount: Number(row.mailbox_count ?? 0),
    records,
    lastCheckedAt: row.last_checked_at ? new Date(row.last_checked_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export interface DomainServiceDeps {
  db?: DbRunner;
  stalwart?: StalwartClient;
  dnsResolver?: DnsResolver;
}

export async function listDomains(
  filters?: { status?: string; q?: string },
  deps: DomainServiceDeps = {},
): Promise<DomainItem[]> {
  const db = deps.db ?? { query };
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters?.status === 'ready') {
    conditions.push(`d.dns_health = 'green'`);
  } else if (filters?.status === 'pending') {
    conditions.push(`d.dns_health = 'yellow'`);
  } else if (filters?.status === 'error') {
    conditions.push(`d.dns_health = 'red'`);
  }

  if (filters?.q?.trim()) {
    params.push(`%${filters.q.trim().toLowerCase()}%`);
    conditions.push(`(LOWER(d.name) LIKE $${params.length} OR LOWER(d.brand_name) LIKE $${params.length})`);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await db.query<DomainRow>(
    `SELECT d.*, COUNT(m.id)::int AS mailbox_count
     FROM domains d
     LEFT JOIN mailboxes m ON m.domain_id = d.id
     ${where}
     GROUP BY d.id
     ORDER BY d.created_at DESC`,
    params,
  );
  return res.rows.map(mapDomainRow);
}

export async function getDomainById(
  id: string,
  deps: DomainServiceDeps = {},
): Promise<DomainItem> {
  const db = deps.db ?? { query };
  const res = await db.query<DomainRow>(
    `SELECT d.*, COUNT(m.id)::int AS mailbox_count
     FROM domains d
     LEFT JOIN mailboxes m ON m.domain_id = d.id
     WHERE d.id = $1
     GROUP BY d.id`,
    [id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'NOT_FOUND', '未找到指定的域名');
  }
  return mapDomainRow(row);
}

export async function createDomain(
  input: z.infer<typeof createDomainSchema>,
  actor: { id: string; email: string; ipAddress: string | null },
  deps: DomainServiceDeps = {},
): Promise<DomainItem> {
  const db = deps.db ?? { query };
  const stalwart = deps.stalwart ?? createStalwartClient();
  const env = getServerEnv();

  const existing = await db.query<{ id: string }>('SELECT id FROM domains WHERE name = $1', [
    input.name,
  ]);
  if (existing.rows.length > 0) {
    throw new AppError(409, 'DOMAIN_ALREADY_EXISTS', `域名 ${input.name} 已存在`);
  }

  // Ensure domain exists in Stalwart before persisting locally
  await stalwart.ensureDomain(input.name, input.brandName);

  const expectedMx = env.defaultMxHosts;
  const recommendedRecords = buildRecommendedDnsRecords({
    domain: input.name,
    outboundChannel: input.outboundChannel,
    expectedMxHosts: expectedMx,
    dkimSelector: input.dkimSelector,
    dkimPublicKey: input.dkimPublicKey,
    mailFromSubdomain: input.mailFromSubdomain,
    sesRegion: env.sesRegion,
  });

  const res = await db.query<DomainRow>(
    `INSERT INTO domains (
       name, brand_name, badge_color, logo_url, notes, default_quota_bytes,
       default_signature_html, outbound_channel, dns_health, sending_enabled,
       dkim_selector, dkim_public_key, mail_from_subdomain, expected_mx_hosts, dns_records_snapshot
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'red', FALSE, $9, $10, $11, $12::jsonb, $13::jsonb)
     RETURNING *, 0 AS mailbox_count`,
    [
      input.name,
      input.brandName,
      input.badgeColor,
      input.logoUrl || null,
      input.notes,
      input.defaultQuotaBytes,
      input.defaultSignatureHtml,
      input.outboundChannel,
      input.dkimSelector,
      input.dkimPublicKey,
      input.mailFromSubdomain,
      JSON.stringify(expectedMx),
      JSON.stringify(recommendedRecords),
    ],
  );

  const created = mapDomainRow(res.rows[0]!);
  await recordAuditLog(
    {
      actorUserId: actor.id,
      actorEmail: actor.email,
      action: 'domain.create',
      targetType: 'domain',
      targetId: created.id,
      summary: `新增域名 ${created.name}（品牌：${created.brandName}）`,
      metadata: { name: created.name, outboundChannel: created.outboundChannel },
      ipAddress: actor.ipAddress,
    },
    db,
  );
  return created;
}

export async function updateDomain(
  id: string,
  input: z.infer<typeof updateDomainSchema>,
  actor: { id: string; email: string; ipAddress: string | null },
  deps: DomainServiceDeps = {},
): Promise<DomainItem> {
  const db = deps.db ?? { query };
  const current = await getDomainById(id, deps);

  if (input.sendingEnabled === true && current.dnsHealth === 'red') {
    throw new AppError(
      400,
      'DOMAIN_DNS_NOT_READY',
      '域名必需的 DNS 记录（MX / SPF / DKIM）尚未巡检通过，无法启用发信',
    );
  }

  const sets: string[] = [];
  const params: unknown[] = [];

  const push = (col: string, val: unknown) => {
    params.push(val);
    sets.push(`${col} = $${params.length}`);
  };

  if (input.brandName !== undefined) push('brand_name', input.brandName);
  if (input.badgeColor !== undefined) push('badge_color', input.badgeColor);
  if (input.logoUrl !== undefined) push('logo_url', input.logoUrl || null);
  if (input.notes !== undefined) push('notes', input.notes);
  if (input.defaultQuotaBytes !== undefined) push('default_quota_bytes', input.defaultQuotaBytes);
  if (input.defaultSignatureHtml !== undefined)
    push('default_signature_html', input.defaultSignatureHtml);
  if (input.outboundChannel !== undefined) push('outbound_channel', input.outboundChannel);
  if (input.dkimSelector !== undefined) push('dkim_selector', input.dkimSelector);
  if (input.dkimPublicKey !== undefined) push('dkim_public_key', input.dkimPublicKey);
  if (input.mailFromSubdomain !== undefined) push('mail_from_subdomain', input.mailFromSubdomain);
  if (input.sendingEnabled !== undefined) push('sending_enabled', input.sendingEnabled);

  if (sets.length === 0) {
    return current;
  }

  sets.push('updated_at = NOW()');
  params.push(id);

  await db.query(`UPDATE domains SET ${sets.join(', ')} WHERE id = $${params.length}`, params);

  const updated = await getDomainById(id, deps);
  await recordAuditLog(
    {
      actorUserId: actor.id,
      actorEmail: actor.email,
      action: 'domain.update',
      targetType: 'domain',
      targetId: id,
      summary: `更新域名 ${updated.name} 配置`,
      metadata: input as Record<string, unknown>,
      ipAddress: actor.ipAddress,
    },
    db,
  );
  return updated;
}

export async function runDomainDnsCheck(
  id: string,
  actor: { id: string; email: string; ipAddress: string | null },
  deps: DomainServiceDeps = {},
): Promise<DomainItem> {
  const db = deps.db ?? { query };
  const resolver = deps.dnsResolver ?? defaultDnsResolver;
  const env = getServerEnv();

  const rawRes = await db.query<DomainRow>(
    `SELECT d.*, COUNT(m.id)::int AS mailbox_count
     FROM domains d
     LEFT JOIN mailboxes m ON m.domain_id = d.id
     WHERE d.id = $1
     GROUP BY d.id`,
    [id],
  );
  const row = rawRes.rows[0];
  if (!row) {
    throw new AppError(404, 'NOT_FOUND', '未找到指定的域名');
  }

  const inspection = await inspectDomainDns(
    {
      domain: row.name,
      outboundChannel: row.outbound_channel,
      expectedMxHosts: row.expected_mx_hosts ?? env.defaultMxHosts,
      dkimSelector: row.dkim_selector,
      dkimPublicKey: row.dkim_public_key,
      mailFromSubdomain: row.mail_from_subdomain,
      sesRegion: env.sesRegion,
    },
    resolver,
  );

  // Enforce red -> sending_enabled = false; allow auto-unlock only if already enabled or keep user choice
  const nextSendingEnabled =
    inspection.dnsHealth === 'red' ? false : row.sending_enabled || inspection.dnsHealth === 'green';

  await db.query(
    `UPDATE domains
     SET dns_health = $1,
         sending_enabled = $2,
         dns_records_snapshot = $3::jsonb,
         last_checked_at = $4,
         updated_at = NOW()
     WHERE id = $5`,
    [
      inspection.dnsHealth,
      nextSendingEnabled,
      JSON.stringify(inspection.records),
      inspection.checkedAt,
      id,
    ],
  );

  await recordAuditLog(
    {
      actorUserId: actor.id,
      actorEmail: actor.email,
      action: 'domain.dns_check',
      targetType: 'domain',
      targetId: id,
      summary: `执行域名 ${row.name} 实时 DNS 巡检，结果：${inspection.dnsHealth.toUpperCase()}`,
      metadata: {
        dnsHealth: inspection.dnsHealth,
        statuses: Object.fromEntries(inspection.records.map((r) => [r.key, r.status])),
      },
      ipAddress: actor.ipAddress,
    },
    db,
  );

  return getDomainById(id, deps);
}
