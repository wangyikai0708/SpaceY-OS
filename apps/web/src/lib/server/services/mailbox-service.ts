import { z } from 'zod';
import type {
  MailboxItem,
  MailboxStatus,
  SpoolerOverview,
  SpoolerSyncStatus,
} from '@/lib/contracts';
import { hasNonAsciiCharacters } from '@/lib/password-policy';
import { recordAuditLog } from '@/lib/server/audit';
import type { DbRunner } from '@/lib/server/db';
import { query, withTransaction } from '@/lib/server/db';
import { AppError } from '@/lib/server/http';
import {
  createSpoolerClient,
  type SpoolerClient,
  type SpoolerWhitelistEntry,
} from '@/lib/server/spooler';
import { createStalwartClient, type StalwartClient } from '@/lib/server/stalwart';

const LOCAL_PART_REGEX = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;
const EMAIL_REGEX = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}$/;

export const createMailboxSchema = z.object({
  domainId: z.string().uuid('请选择有效的域名'),
  localPart: z
    .string()
    .trim()
    .toLowerCase()
    .regex(LOCAL_PART_REGEX, '邮箱前缀仅支持小写字母、数字及 . _ + -'),
  displayName: z.string().trim().min(1, '请输入显示名称').max(80),
  password: z
    .string()
    .min(10, '初始密码至少 10 位')
    .max(128)
    .refine(
      (v) => !hasNonAsciiCharacters(v),
      '邮箱密码仅支持半角 ASCII 字符（英文、数字及常见英文标点），请勿包含中文或全角符号',
    ),
  quotaBytes: z.number().int().min(0).optional(),
  aliases: z.array(z.string().trim().toLowerCase()).max(20).default([]),
  dailySendLimit: z.number().int().min(1).max(5000).default(200),
  boundUserIds: z.array(z.string().uuid()).default([]),
  defaultSignatureHtml: z.string().max(10_000).default(''),
});

export const updateMailboxSchema = z.object({
  displayName: z.string().trim().min(1).max(80).optional(),
  quotaBytes: z.number().int().min(0).optional(),
  aliases: z.array(z.string().trim().toLowerCase()).max(20).optional(),
  dailySendLimit: z.number().int().min(1).max(5000).optional(),
  boundUserIds: z.array(z.string().uuid()).optional(),
  newPassword: z
    .string()
    .min(10, '新密码至少 10 位')
    .max(128)
    .refine(
      (v) => !hasNonAsciiCharacters(v),
      '邮箱密码仅支持半角 ASCII 字符（英文、数字及常见英文标点），请勿包含中文或全角符号',
    )
    .optional(),
  defaultSignatureHtml: z.string().max(10_000).optional(),
});

export const suspendMailboxSchema = z.object({
  strategy: z.enum(['reject', 'archive']),
  archiveForwardTo: z
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => v === '' || EMAIL_REGEX.test(v), '归档转发邮箱格式无效')
    .optional(),
  reason: z.string().trim().max(240).optional(),
});

export const deleteMailboxSchema = z.object({
  confirmAddress: z.string().trim().toLowerCase(),
});

interface MailboxRow {
  id: string;
  domain_id: string;
  domain_name: string;
  domain_badge_color: string;
  local_part: string;
  address: string;
  display_name: string;
  aliases: string[] | null;
  quota_bytes: string | number;
  used_bytes: string | number;
  status: MailboxStatus;
  archive_forward_to: string | null;
  spooler_sync_status: SpoolerSyncStatus;
  spooler_last_error: string | null;
  spooler_synced_at: Date | string | null;
  daily_send_limit: number;
  default_signature_html: string;
  stalwart_principal_name: string;
  suspended_at: Date | string | null;
  created_at: Date | string;
  bound_user_ids?: string[] | null;
}

function mapMailboxRow(row: MailboxRow): MailboxItem {
  return {
    id: row.id,
    domainId: row.domain_id,
    domainName: row.domain_name,
    domainBadgeColor: row.domain_badge_color,
    address: row.address,
    localPart: row.local_part,
    displayName: row.display_name,
    aliases: Array.isArray(row.aliases) ? row.aliases : [],
    quotaBytes: Number(row.quota_bytes),
    usedBytes: Number(row.used_bytes),
    status: row.status,
    archiveForwardTo: row.archive_forward_to,
    spoolerSyncStatus: row.spooler_sync_status,
    spoolerLastError: row.spooler_last_error,
    spoolerSyncedAt: row.spooler_synced_at ? new Date(row.spooler_synced_at).toISOString() : null,
    boundUserIds: Array.isArray(row.bound_user_ids)
      ? row.bound_user_ids.filter(Boolean)
      : [],
    dailySendLimit: Number(row.daily_send_limit),
    defaultSignatureHtml: row.default_signature_html,
    createdAt: new Date(row.created_at).toISOString(),
    suspendedAt: row.suspended_at ? new Date(row.suspended_at).toISOString() : null,
  };
}

function normalizeAliases(rawAliases: string[], domainName: string, primaryAddress: string): string[] {
  const result = new Set<string>();
  for (const raw of rawAliases) {
    const cleaned = raw.trim().toLowerCase();
    if (!cleaned) continue;
    const addr = cleaned.includes('@') ? cleaned : `${cleaned}@${domainName}`;
    if (!EMAIL_REGEX.test(addr)) {
      throw new AppError(400, 'VALIDATION_ERROR', `别名地址格式无效：${raw}`);
    }
    if (addr !== primaryAddress) {
      result.add(addr);
    }
  }
  return Array.from(result);
}

export interface MailboxServiceDeps {
  db?: DbRunner;
  runInTx?: <T>(fn: (runner: DbRunner) => Promise<T>) => Promise<T>;
  stalwart?: StalwartClient;
  spooler?: SpoolerClient;
}

function getTxRunner(deps: MailboxServiceDeps): <T>(fn: (runner: DbRunner) => Promise<T>) => Promise<T> {
  if (deps.runInTx) return deps.runInTx;
  if (deps.db) {
    const db = deps.db;
    return (fn) => fn(db);
  }
  return (fn) => withTransaction(fn);
}

export async function listMailboxes(
  filters?: { domainId?: string; status?: string; q?: string; limit?: number; offset?: number },
  deps: MailboxServiceDeps = {},
): Promise<{ items: MailboxItem[]; total: number }> {
  const db = deps.db ?? { query };
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters?.domainId) {
    params.push(filters.domainId);
    conditions.push(`m.domain_id = $${params.length}`);
  }
  if (filters?.status && filters.status !== 'all') {
    const statusMap: Record<string, MailboxStatus> = {
      active: 'active',
      archived: 'suspended_archive',
      suspended_archive: 'suspended_archive',
      rejected: 'suspended_reject',
      suspended_reject: 'suspended_reject',
    };
    const mapped = statusMap[filters.status];
    if (mapped) {
      params.push(mapped);
      conditions.push(`m.status = $${params.length}`);
    }
  }
  if (filters?.q?.trim()) {
    params.push(`%${filters.q.trim().toLowerCase()}%`);
    conditions.push(
      `(LOWER(m.address) LIKE $${params.length} OR LOWER(m.display_name) LIKE $${params.length} OR LOWER(m.aliases::text) LIKE $${params.length})`,
    );
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = Math.min(100, Math.max(1, filters?.limit ?? 50));
  const offset = Math.max(0, filters?.offset ?? 0);

  const countRes = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM mailboxes m ${where}`,
    params,
  );
  const total = Number(countRes.rows[0]?.count ?? 0);

  const listParams = [...params, limit, offset];
  const res = await db.query<MailboxRow>(
    `SELECT
       m.*,
       d.name AS domain_name,
       d.badge_color AS domain_badge_color,
       COALESCE(
         ARRAY_AGG(b.user_id) FILTER (WHERE b.user_id IS NOT NULL),
         ARRAY[]::uuid[]
       ) AS bound_user_ids
     FROM mailboxes m
     JOIN domains d ON d.id = m.domain_id
     LEFT JOIN mailbox_bindings b ON b.mailbox_id = m.id
     ${where}
     GROUP BY m.id, d.name, d.badge_color
     ORDER BY m.created_at DESC
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams,
  );

  return { items: res.rows.map(mapMailboxRow), total };
}

export async function getMailboxById(
  id: string,
  deps: MailboxServiceDeps = {},
): Promise<MailboxItem> {
  const db = deps.db ?? { query };
  const res = await db.query<MailboxRow>(
    `SELECT
       m.*,
       d.name AS domain_name,
       d.badge_color AS domain_badge_color,
       COALESCE(
         ARRAY_AGG(b.user_id) FILTER (WHERE b.user_id IS NOT NULL),
         ARRAY[]::uuid[]
       ) AS bound_user_ids
     FROM mailboxes m
     JOIN domains d ON d.id = m.domain_id
     LEFT JOIN mailbox_bindings b ON b.mailbox_id = m.id
     WHERE m.id = $1
     GROUP BY m.id, d.name, d.badge_color`,
    [id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'NOT_FOUND', '未找到指定的邮箱账号');
  }
  return mapMailboxRow(row);
}

/**
 * Syncs a single mailbox's address + aliases to VPS Edge Spooler.
 * Never throws on transient Spooler errors; records degraded sync status in DB
 * so admins see a clear warning badge and can retry/reconcile.
 */
async function syncMailboxToSpooler(
  params: {
    mailboxId: string;
    upsertEntries: SpoolerWhitelistEntry[];
    deleteAddresses?: string[];
  },
  deps: { db: DbRunner; spooler: SpoolerClient },
): Promise<{ status: SpoolerSyncStatus; error: string | null }> {
  try {
    if (params.deleteAddresses && params.deleteAddresses.length > 0) {
      await deps.spooler.deleteEntries(params.deleteAddresses);
    }
    if (params.upsertEntries.length > 0) {
      await deps.spooler.upsertEntries(params.upsertEntries);
    }
    await deps.db.query(
      `UPDATE mailboxes
       SET spooler_sync_status = 'synced',
           spooler_last_error = NULL,
           spooler_synced_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [params.mailboxId],
    );
    return { status: 'synced', error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await deps.db.query(
      `UPDATE mailboxes
       SET spooler_sync_status = 'pending',
           spooler_last_error = $1,
           updated_at = NOW()
       WHERE id = $2`,
      [message.slice(0, 500), params.mailboxId],
    );
    return { status: 'pending', error: message };
  }
}

export async function createMailbox(
  input: z.infer<typeof createMailboxSchema>,
  actor: { id: string; email: string; ipAddress: string | null },
  deps: MailboxServiceDeps = {},
): Promise<{ mailbox: MailboxItem; warning?: string }> {
  const db = deps.db ?? { query };
  const stalwart = deps.stalwart ?? createStalwartClient();
  const spooler = deps.spooler ?? createSpoolerClient();
  const runInTx = getTxRunner(deps);

  const domRes = await db.query<{
    id: string;
    name: string;
    brand_name: string;
    default_quota_bytes: string | number;
  }>('SELECT id, name, brand_name, default_quota_bytes FROM domains WHERE id = $1', [
    input.domainId,
  ]);
  const domain = domRes.rows[0];
  if (!domain) {
    throw new AppError(404, 'NOT_FOUND', '所选域名不存在');
  }

  const address = `${input.localPart}@${domain.name}`;
  const aliases = normalizeAliases(input.aliases, domain.name, address);
  const quotaBytes = input.quotaBytes ?? Number(domain.default_quota_bytes);
  const boundUserIds = input.boundUserIds.length > 0 ? input.boundUserIds : [actor.id];

  const dupRes = await db.query<{ id: string }>(
    'SELECT id FROM mailboxes WHERE address = $1',
    [address],
  );
  if (dupRes.rows.length > 0) {
    throw new AppError(409, 'MAILBOX_ALREADY_EXISTS', `邮箱账号 ${address} 已存在`);
  }

  // 1. Provision in Stalwart first
  await stalwart.ensureDomain(domain.name, domain.brand_name);
  await stalwart.createMailbox({
    address,
    displayName: input.displayName,
    aliases,
    password: input.password,
    quotaBytes,
  });

  // 2. Persist in PostgreSQL; compensate by deleting Stalwart principal if DB transaction fails
  let mailboxId: string;
  try {
    mailboxId = await runInTx(async (tx) => {
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO mailboxes (
           domain_id, local_part, address, display_name, aliases, quota_bytes,
           status, spooler_sync_status, daily_send_limit, default_signature_html,
           stalwart_principal_name
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'active', 'pending', $7, $8, $3)
         RETURNING id`,
        [
          domain.id,
          input.localPart,
          address,
          input.displayName,
          JSON.stringify(aliases),
          quotaBytes,
          input.dailySendLimit,
          input.defaultSignatureHtml,
        ],
      );
      const id = ins.rows[0]!.id;
      for (const uid of Array.from(new Set(boundUserIds))) {
        await tx.query(
          `INSERT INTO mailbox_bindings (mailbox_id, user_id, can_send)
           VALUES ($1, $2, TRUE)
           ON CONFLICT (mailbox_id, user_id) DO NOTHING`,
          [id, uid],
        );
      }
      return id;
    });
  } catch (dbErr) {
    // Compensating rollback so Stalwart does not retain an orphan mailbox
    await stalwart.deletePrincipal(address).catch((rollbackErr) => {
      console.error('[MailboxService] Failed to rollback Stalwart principal after DB error:', rollbackErr);
    });
    throw dbErr;
  }

  // 3. Synchronize address + aliases to VPS Edge Spooler whitelist
  const entries: SpoolerWhitelistEntry[] = [address, ...aliases].map((addr) => ({
    address: addr,
    status: 'active',
  }));
  const syncResult = await syncMailboxToSpooler(
    { mailboxId, upsertEntries: entries },
    { db, spooler },
  );

  await recordAuditLog(
    {
      actorUserId: actor.id,
      actorEmail: actor.email,
      action: 'mailbox.create',
      targetType: 'mailbox',
      targetId: mailboxId,
      summary: `创建邮箱 ${address}（别名 ${aliases.length} 个，白名单同步：${syncResult.status}）`,
      metadata: { address, aliases, quotaBytes, spoolerSyncStatus: syncResult.status },
      ipAddress: actor.ipAddress,
    },
    db,
  );

  const mailbox = await getMailboxById(mailboxId, deps);
  return {
    mailbox,
    ...(syncResult.error
      ? {
          warning: `邮箱已创建，但 VPS Edge Spooler 白名单同步暂未成功（已标记为待同步）：${syncResult.error}`,
        }
      : {}),
  };
}

export async function updateMailbox(
  id: string,
  input: z.infer<typeof updateMailboxSchema>,
  actor: { id: string; email: string; ipAddress: string | null },
  deps: MailboxServiceDeps = {},
): Promise<{ mailbox: MailboxItem; warning?: string }> {
  const db = deps.db ?? { query };
  const stalwart = deps.stalwart ?? createStalwartClient();
  const spooler = deps.spooler ?? createSpoolerClient();
  const runInTx = getTxRunner(deps);

  const current = await getMailboxById(id, deps);
  const nextAliases =
    input.aliases !== undefined
      ? normalizeAliases(input.aliases, current.domainName, current.address)
      : current.aliases;

  // 1. Update Stalwart principal
  await stalwart.updateMailbox(current.address, {
    primaryAddress: current.address,
    displayName: input.displayName,
    aliases: input.aliases !== undefined ? nextAliases : undefined,
    quotaBytes: input.quotaBytes,
    newPassword: input.newPassword,
  });

  // 2. Update PostgreSQL metadata & user bindings
  await runInTx(async (tx) => {
    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (col: string, val: unknown) => {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    };

    if (input.displayName !== undefined) push('display_name', input.displayName);
    if (input.quotaBytes !== undefined) push('quota_bytes', input.quotaBytes);
    if (input.aliases !== undefined) push('aliases', JSON.stringify(nextAliases));
    if (input.dailySendLimit !== undefined) push('daily_send_limit', input.dailySendLimit);
    if (input.defaultSignatureHtml !== undefined)
      push('default_signature_html', input.defaultSignatureHtml);

    if (sets.length > 0) {
      sets.push('updated_at = NOW()');
      params.push(id);
      await tx.query(`UPDATE mailboxes SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    }

    if (input.boundUserIds !== undefined) {
      await tx.query('DELETE FROM mailbox_bindings WHERE mailbox_id = $1', [id]);
      for (const uid of Array.from(new Set(input.boundUserIds))) {
        await tx.query(
          `INSERT INTO mailbox_bindings (mailbox_id, user_id, can_send)
           VALUES ($1, $2, TRUE)
           ON CONFLICT (mailbox_id, user_id) DO NOTHING`,
          [id, uid],
        );
      }
    }
  });

  // 3. If aliases changed, push diff to Edge Spooler
  let warning: string | undefined;
  if (input.aliases !== undefined) {
    const prevSet = new Set(current.aliases);
    const nextSet = new Set(nextAliases);
    const removedAliases = Array.from(prevSet).filter((a) => !nextSet.has(a));
    const upsertEntries: SpoolerWhitelistEntry[] = [current.address, ...nextAliases].map(
      (addr) => ({
        address: addr,
        status: current.status,
      }),
    );

    const syncResult = await syncMailboxToSpooler(
      { mailboxId: id, upsertEntries, deleteAddresses: removedAliases },
      { db, spooler },
    );
    if (syncResult.error) {
      warning = `邮箱配置已更新，但白名单增量同步失败（已标记待同步）：${syncResult.error}`;
    }
  }

  await recordAuditLog(
    {
      actorUserId: actor.id,
      actorEmail: actor.email,
      action: input.newPassword ? 'mailbox.update_and_reset_password' : 'mailbox.update',
      targetType: 'mailbox',
      targetId: id,
      summary: `更新邮箱 ${current.address}${input.newPassword ? '（含密码重置）' : ''}`,
      metadata: {
        address: current.address,
        aliasesChanged: input.aliases !== undefined,
        passwordReset: Boolean(input.newPassword),
        quotaBytes: input.quotaBytes,
      },
      ipAddress: actor.ipAddress,
    },
    db,
  );

  const updated = await getMailboxById(id, deps);
  return { mailbox: updated, ...(warning ? { warning } : {}) };
}

export async function suspendMailbox(
  id: string,
  input: z.infer<typeof suspendMailboxSchema>,
  actor: { id: string; email: string; ipAddress: string | null },
  deps: MailboxServiceDeps = {},
): Promise<{ mailbox: MailboxItem; warning?: string }> {
  const db = deps.db ?? { query };
  const stalwart = deps.stalwart ?? createStalwartClient();
  const spooler = deps.spooler ?? createSpoolerClient();

  const current = await getMailboxById(id, deps);
  const nextStatus: MailboxStatus =
    input.strategy === 'reject' ? 'suspended_reject' : 'suspended_archive';
  const archiveForwardTo =
    input.strategy === 'archive' && input.archiveForwardTo ? input.archiveForwardTo : null;

  await stalwart.suspendMailbox(current.address, input.strategy);

  await db.query(
    `UPDATE mailboxes
     SET status = $1,
         archive_forward_to = $2,
         suspended_at = NOW(),
         updated_at = NOW()
     WHERE id = $3`,
    [nextStatus, archiveForwardTo, id],
  );

  const allAddresses = [current.address, ...current.aliases];
  const syncResult = await syncMailboxToSpooler(
    {
      mailboxId: id,
      upsertEntries: allAddresses.map((address) => ({ address, status: nextStatus })),
    },
    { db, spooler },
  );

  await recordAuditLog(
    {
      actorUserId: actor.id,
      actorEmail: actor.email,
      action: 'mailbox.suspend',
      targetType: 'mailbox',
      targetId: id,
      summary: `停用邮箱 ${current.address}（策略：${input.strategy === 'reject' ? '直接拒收 550' : '只读归档'}）`,
      metadata: {
        address: current.address,
        strategy: input.strategy,
        archiveForwardTo,
        reason: input.reason ?? null,
        spoolerSyncStatus: syncResult.status,
      },
      ipAddress: actor.ipAddress,
    },
    db,
  );

  const updated = await getMailboxById(id, deps);
  return {
    mailbox: updated,
    ...(syncResult.error
      ? { warning: `Stalwart 已停用该账号，但 VPS 白名单更新失败：${syncResult.error}` }
      : {}),
  };
}

export async function restoreMailbox(
  id: string,
  actor: { id: string; email: string; ipAddress: string | null },
  deps: MailboxServiceDeps = {},
): Promise<{ mailbox: MailboxItem; warning?: string }> {
  const db = deps.db ?? { query };
  const stalwart = deps.stalwart ?? createStalwartClient();
  const spooler = deps.spooler ?? createSpoolerClient();

  const current = await getMailboxById(id, deps);
  await stalwart.restoreMailbox(current.address);

  await db.query(
    `UPDATE mailboxes
     SET status = 'active',
         archive_forward_to = NULL,
         suspended_at = NULL,
         updated_at = NOW()
     WHERE id = $1`,
    [id],
  );

  const allAddresses = [current.address, ...current.aliases];
  const syncResult = await syncMailboxToSpooler(
    {
      mailboxId: id,
      upsertEntries: allAddresses.map((address) => ({ address, status: 'active' })),
    },
    { db, spooler },
  );

  await recordAuditLog(
    {
      actorUserId: actor.id,
      actorEmail: actor.email,
      action: 'mailbox.restore',
      targetType: 'mailbox',
      targetId: id,
      summary: `恢复邮箱 ${current.address} 为正常启用状态`,
      metadata: { address: current.address, spoolerSyncStatus: syncResult.status },
      ipAddress: actor.ipAddress,
    },
    db,
  );

  const updated = await getMailboxById(id, deps);
  return {
    mailbox: updated,
    ...(syncResult.error
      ? { warning: `Stalwart 已恢复该账号，但 VPS 白名单同步失败：${syncResult.error}` }
      : {}),
  };
}

export async function deleteMailbox(
  id: string,
  confirmAddress: string,
  actor: { id: string; email: string; ipAddress: string | null },
  deps: MailboxServiceDeps = {},
): Promise<{ deletedAddress: string; warning?: string }> {
  const db = deps.db ?? { query };
  const stalwart = deps.stalwart ?? createStalwartClient();
  const spooler = deps.spooler ?? createSpoolerClient();

  const current = await getMailboxById(id, deps);
  if (confirmAddress.trim().toLowerCase() !== current.address.toLowerCase()) {
    throw new AppError(400, 'VALIDATION_ERROR', '确认邮箱地址不匹配，已取消永久删除');
  }

  await stalwart.deletePrincipal(current.address);

  let warning: string | undefined;
  const allAddresses = [current.address, ...current.aliases];
  try {
    await spooler.deleteEntries(allAddresses);
  } catch (err) {
    warning = `Stalwart 账号与本地记录已删除，但 VPS 白名单清理失败，请执行全量对账：${err instanceof Error ? err.message : String(err)}`;
  }

  await db.query('DELETE FROM mailboxes WHERE id = $1', [id]);

  await recordAuditLog(
    {
      actorUserId: actor.id,
      actorEmail: actor.email,
      action: 'mailbox.delete',
      targetType: 'mailbox',
      targetId: id,
      summary: `永久删除邮箱 ${current.address}（含 ${current.aliases.length} 个别名）`,
      metadata: { address: current.address, aliases: current.aliases, warning: warning ?? null },
      ipAddress: actor.ipAddress,
    },
    db,
  );

  return { deletedAddress: current.address, ...(warning ? { warning } : {}) };
}

export async function reconcileSpoolerWhitelist(
  actor: { id: string; email: string; ipAddress: string | null },
  deps: MailboxServiceDeps = {},
): Promise<{
  syncedMailboxes: number;
  syncedAddresses: number;
  whitelistVersion: number;
  kvSync?: { enabled: boolean; synced: boolean; error?: string };
}> {
  const db = deps.db ?? { query };
  const spooler = deps.spooler ?? createSpoolerClient();

  const res = await db.query<{
    id: string;
    address: string;
    aliases: string[] | null;
    status: MailboxStatus;
  }>('SELECT id, address, aliases, status FROM mailboxes ORDER BY address ASC');

  const entries: SpoolerWhitelistEntry[] = [];
  for (const row of res.rows) {
    entries.push({ address: row.address, status: row.status });
    if (Array.isArray(row.aliases)) {
      for (const alias of row.aliases) {
        if (alias) {
          entries.push({ address: alias, status: row.status });
        }
      }
    }
  }

  try {
    const result = await spooler.replaceWhitelist(entries);
    await db.query(
      `UPDATE mailboxes
       SET spooler_sync_status = 'synced',
           spooler_last_error = NULL,
           spooler_synced_at = NOW(),
           updated_at = NOW()`,
    );

    await recordAuditLog(
      {
        actorUserId: actor.id,
        actorEmail: actor.email,
        action: 'spooler.reconcile',
        targetType: 'edge_spooler',
        targetId: 'whitelist',
        summary: `完成 Edge Spooler 全量白名单对账（${res.rows.length} 个邮箱 / ${entries.length} 条地址，版本 v${result.version}）`,
        metadata: {
          mailboxCount: res.rows.length,
          addressCount: entries.length,
          version: result.version,
          kvSync: result.kvSync ?? null,
        },
        ipAddress: actor.ipAddress,
      },
      db,
    );

    return {
      syncedMailboxes: res.rows.length,
      syncedAddresses: entries.length,
      whitelistVersion: result.version,
      kvSync: result.kvSync,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await recordAuditLog(
      {
        actorUserId: actor.id,
        actorEmail: actor.email,
        action: 'spooler.reconcile_failed',
        targetType: 'edge_spooler',
        targetId: 'whitelist',
        summary: `Edge Spooler 全量白名单对账失败：${msg}`,
        ipAddress: actor.ipAddress,
      },
      db,
    );
    throw new AppError(502, 'SPOOLER_SYNC_DEGRADED', `VPS Edge Spooler 全量对账失败：${msg}`);
  }
}

export async function getSpoolerOverview(
  deps: MailboxServiceDeps = {},
): Promise<SpoolerOverview> {
  const db = deps.db ?? { query };
  const spooler = deps.spooler ?? createSpoolerClient();
  const stalwart = deps.stalwart ?? createStalwartClient();

  const [syncCountsRes, stalwartHealthy] = await Promise.all([
    db.query<{ spooler_sync_status: SpoolerSyncStatus; count: string }>(
      `SELECT spooler_sync_status, COUNT(*)::text AS count
       FROM mailboxes
       GROUP BY spooler_sync_status`,
    ),
    stalwart.healthCheck(),
  ]);

  let pendingSyncMailboxes = 0;
  let failedSyncMailboxes = 0;
  for (const row of syncCountsRes.rows) {
    if (row.spooler_sync_status === 'pending') pendingSyncMailboxes = Number(row.count);
    if (row.spooler_sync_status === 'failed') failedSyncMailboxes = Number(row.count);
  }

  try {
    const [stats, whitelist] = await Promise.all([
      spooler.getQueueStats(),
      spooler.getWhitelist(),
    ]);
    return {
      reachable: true,
      stats,
      whitelistVersion: whitelist.version,
      whitelistCount: whitelist.count,
      pendingSyncMailboxes,
      failedSyncMailboxes,
      stalwartHealthy,
    };
  } catch (err) {
    return {
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
      stats: null,
      whitelistVersion: null,
      whitelistCount: null,
      pendingSyncMailboxes,
      failedSyncMailboxes,
      stalwartHealthy,
    };
  }
}
