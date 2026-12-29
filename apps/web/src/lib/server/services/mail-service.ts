import { z } from 'zod';
import type {
  BatchMailAction,
  DnsHealthLevel,
  DraftMailResponse,
  MailDetail,
  MailFolderCounts,
  MailListItem,
  MailMessagesResponseData,
  MailboxStatus,
  SystemFolder,
  UploadedAttachment,
} from '@/lib/contracts';
import {
  isDangerousAttachmentFilename,
  sanitizeAttachmentFilename,
} from '@/lib/sanitize/mail-html';
import { recordAuditLog } from '@/lib/server/audit';
import type { DbRunner } from '@/lib/server/db';
import { query } from '@/lib/server/db';
import { getServerEnv } from '@/lib/server/env';
import { AppError } from '@/lib/server/http';
import {
  createMailProvider,
  parseCompositeMailId,
  parseSearchQueryText,
  type AuthorizedMailboxContext,
  type JmapDownloadBlobResult,
  type MailProvider,
} from '@/lib/server/jmap';
import { htmlToPlainText } from '@/lib/server/sanitize-html';

const EMAIL_ADDR_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export const SYSTEM_FOLDERS: SystemFolder[] = [
  'inbox',
  'sent',
  'drafts',
  'archive',
  'spam',
  'trash',
];

export const batchActionSchema = z.object({
  ids: z.array(z.string().min(3)).min(1, '请至少选择一封邮件').max(100),
  action: z.enum([
    'mark_read',
    'mark_unread',
    'star',
    'unstar',
    'archive',
    'trash',
    'spam',
    'move',
    'delete_forever',
  ]),
  targetFolder: z.enum(['inbox', 'sent', 'drafts', 'archive', 'spam', 'trash']).optional(),
});

export const trustedSenderSchema = z.object({
  senderAddress: z
    .string()
    .trim()
    .toLowerCase()
    .regex(EMAIL_ADDR_REGEX, '请输入有效的发件人邮箱地址'),
});

const attachmentRefSchema = z.object({
  blobId: z.string().min(1),
  filename: z.string().min(1).max(200),
  mimeType: z.string().min(1).max(160),
  sizeBytes: z.number().int().min(0),
});

export const draftMailSchema = z.object({
  draftId: z.string().trim().min(1).max(160).optional(),
  fromMailboxId: z.string().min(1, '请选择发件邮箱'),
  fromAddress: z.string().trim().toLowerCase().regex(EMAIL_ADDR_REGEX, '发件地址格式无效').optional(),
  to: z.array(z.string().trim().toLowerCase().regex(EMAIL_ADDR_REGEX, '收件人邮箱格式无效')).max(100).default([]),
  cc: z.array(z.string().trim().toLowerCase().regex(EMAIL_ADDR_REGEX, '抄送人邮箱格式无效')).max(100).default([]),
  bcc: z.array(z.string().trim().toLowerCase().regex(EMAIL_ADDR_REGEX, '密送人邮箱格式无效')).max(100).default([]),
  subject: z.string().max(300).default(''),
  htmlBody: z.string().max(1_000_000).default(''),
  textBody: z.string().max(500_000).default(''),
  inReplyToMessageId: z.string().trim().max(300).optional(),
  attachmentIds: z.array(z.string().min(1)).max(30).optional(),
  attachments: z.array(attachmentRefSchema).max(30).optional(),
});

export const sendMailSchema = draftMailSchema.extend({
  to: z
    .array(z.string().trim().toLowerCase().regex(EMAIL_ADDR_REGEX, '收件人邮箱格式无效'))
    .min(1, '请至少填写一位有效收件人')
    .max(100),
});

export interface MailServiceDeps {
  db?: DbRunner;
  provider?: MailProvider;
  maxAttachmentBytes?: number;
}

interface UploadedBlobMeta {
  blobId: string;
  mailboxId: string;
  userId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
}

declare global {
  var __spaceyUploadedBlobs: Map<string, UploadedBlobMeta> | undefined;
}

function getUploadedBlobRegistry(): Map<string, UploadedBlobMeta> {
  if (!globalThis.__spaceyUploadedBlobs) {
    globalThis.__spaceyUploadedBlobs = new Map();
  }
  return globalThis.__spaceyUploadedBlobs;
}

export async function loadAuthorizedMailboxesForUser(
  userId: string,
  db: DbRunner = { query },
): Promise<AuthorizedMailboxContext[]> {
  const res = await db.query<{
    mailbox_id: string;
    address: string;
    local_part: string;
    display_name: string;
    aliases: string[] | null;
    status: MailboxStatus;
    can_send: boolean;
    domain_id: string;
    domain_name: string;
    domain_brand_name: string;
    badge_color: string;
    sending_enabled: boolean;
    dns_health: DnsHealthLevel;
    default_signature_html: string;
    domain_signature_html: string;
    stalwart_principal_name: string;
  }>(
    `SELECT
       m.id AS mailbox_id,
       m.address,
       m.local_part,
       m.display_name,
       m.aliases,
       m.status,
       b.can_send,
       d.id AS domain_id,
       d.name AS domain_name,
       d.brand_name AS domain_brand_name,
       d.badge_color,
       d.sending_enabled,
       d.dns_health,
       m.default_signature_html,
       d.default_signature_html AS domain_signature_html,
       m.stalwart_principal_name
     FROM mailbox_bindings b
     JOIN mailboxes m ON m.id = b.mailbox_id
     JOIN domains d ON d.id = m.domain_id
     WHERE b.user_id = $1 AND m.status <> 'suspended_reject'
     ORDER BY d.name ASC, m.address ASC`,
    [userId],
  );

  return res.rows.map((r) => ({
    mailboxId: r.mailbox_id,
    address: r.address.toLowerCase(),
    localPart: r.local_part,
    displayName: r.display_name,
    aliases: Array.isArray(r.aliases) ? r.aliases.map((a) => a.toLowerCase()) : [],
    status: r.status,
    canSend: Boolean(r.can_send) && r.status === 'active',
    domainId: r.domain_id,
    domainName: r.domain_name.toLowerCase(),
    domainBrandName: r.domain_brand_name || r.domain_name,
    domainBadgeColor: r.badge_color,
    sendingEnabled: r.dns_health === 'red' ? false : Boolean(r.sending_enabled),
    dnsHealth: r.dns_health ?? 'red',
    defaultSignatureHtml: r.default_signature_html || r.domain_signature_html || '',
    stalwartPrincipalName: r.stalwart_principal_name || r.address.toLowerCase(),
  }));
}

function parseScopeParam(rawScope?: string | null):
  | { type: 'unified' }
  | { type: 'domain'; domainId: string }
  | { type: 'mailbox'; mailboxId: string } {
  const scope = (rawScope ?? 'unified').trim();
  if (!scope || scope === 'unified') return { type: 'unified' };
  if (scope.startsWith('domain:')) {
    const domainId = scope.slice('domain:'.length).trim();
    if (!domainId) throw new AppError(400, 'VALIDATION_ERROR', '无效的域名视图范围参数');
    return { type: 'domain', domainId };
  }
  if (scope.startsWith('mailbox:')) {
    const mailboxId = scope.slice('mailbox:'.length).trim();
    if (!mailboxId) throw new AppError(400, 'VALIDATION_ERROR', '无效的邮箱视图范围参数');
    return { type: 'mailbox', mailboxId };
  }
  throw new AppError(400, 'VALIDATION_ERROR', `不支持的 scope 参数：${scope}`);
}

function decodeCursorOffset(cursor?: string | null): number {
  if (!cursor) return 0;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function encodeCursorOffset(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64url');
}

function emptyCounts(): MailFolderCounts {
  return {
    inbox: 0,
    unread: 0,
    starred: 0,
    sent: 0,
    drafts: 0,
    archive: 0,
    spam: 0,
    trash: 0,
  };
}

export function assertAuthorizedFromIdentity(
  authorizedMailboxes: AuthorizedMailboxContext[],
  fromMailboxId: string,
  fromAddress?: string,
): { ctx: AuthorizedMailboxContext; resolvedFromAddress: string } {
  const ctx = authorizedMailboxes.find((m) => m.mailboxId === fromMailboxId);
  if (!ctx) {
    throw new AppError(403, 'FORBIDDEN', '您无权使用该发件邮箱（未授权绑定）');
  }
  if (ctx.status !== 'active') {
    throw new AppError(403, 'FORBIDDEN', `邮箱 ${ctx.address} 当前为只读归档或已停用状态，禁止发信`);
  }
  if (!ctx.canSend) {
    throw new AppError(403, 'FORBIDDEN', `您仅有 ${ctx.address} 的只读权限，无权发送邮件`);
  }

  const candidate = (fromAddress ?? ctx.address).trim().toLowerCase();
  const allowedAddresses = new Set([ctx.address.toLowerCase(), ...ctx.aliases.map((a) => a.toLowerCase())]);
  if (!allowedAddresses.has(candidate)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `发件身份 ${candidate} 不属于邮箱 ${ctx.address} 及其已授权别名，已拦截越权发信`,
    );
  }

  return { ctx, resolvedFromAddress: candidate };
}

export async function listMailMessages(
  userId: string,
  params: {
    scope?: string | null;
    folder?: string | null;
    q?: string | null;
    unread?: boolean;
    starred?: boolean;
    hasAttachment?: boolean;
    cursor?: string | null;
    limit?: number;
  },
  deps: MailServiceDeps = {},
): Promise<{
  data: MailMessagesResponseData;
  meta: { nextCursor: string | null; hasMore: boolean; total: number; warning?: string };
}> {
  const db = deps.db ?? { query };
  const provider = deps.provider ?? createMailProvider();
  const authorized = await loadAuthorizedMailboxesForUser(userId, db);

  const scope = parseScopeParam(params.scope);
  const folder: SystemFolder = SYSTEM_FOLDERS.includes(params.folder as SystemFolder)
    ? (params.folder as SystemFolder)
    : 'inbox';
  const limit = Math.min(100, Math.max(1, params.limit ?? 30));
  const offset = decodeCursorOffset(params.cursor);

  let targetMailboxes = authorized;
  if (scope.type === 'domain') {
    targetMailboxes = authorized.filter((m) => m.domainId === scope.domainId);
    if (targetMailboxes.length === 0) {
      throw new AppError(403, 'FORBIDDEN', '您无权访问该域名下的邮箱视图');
    }
  } else if (scope.type === 'mailbox') {
    targetMailboxes = authorized.filter((m) => m.mailboxId === scope.mailboxId);
    if (targetMailboxes.length === 0) {
      throw new AppError(403, 'FORBIDDEN', '您无权访问该邮箱账号');
    }
  }

  // Optional inline domain: filter inside search query
  if (params.q?.trim()) {
    const parsedQ = parseSearchQueryText(params.q);
    if (parsedQ.domain) {
      targetMailboxes = targetMailboxes.filter(
        (m) => m.domainName.toLowerCase() === parsedQ.domain,
      );
    }
  }

  if (authorized.length === 0) {
    return {
      data: {
        items: [],
        counts: emptyCounts(),
        mailboxUnread: {},
        mode: provider.mode,
      },
      meta: { nextCursor: null, hasMore: false, total: 0 },
    };
  }

  // Fetch per-mailbox unread counts across all authorized mailboxes for sidebar badges
  const countsSettled = await Promise.allSettled(
    authorized.map(async (ctx) => ({
      ctx,
      counts: await provider.getFolderCounts(ctx),
    })),
  );

  const mailboxUnread: Record<string, number> = {};
  const scopedCounts = emptyCounts();
  const targetIdSet = new Set(targetMailboxes.map((m) => m.mailboxId));
  const degradedMailboxes: string[] = [];

  for (const res of countsSettled) {
    if (res.status === 'fulfilled') {
      const { ctx, counts } = res.value;
      mailboxUnread[ctx.mailboxId] = counts.unread;
      if (targetIdSet.has(ctx.mailboxId)) {
        scopedCounts.inbox += counts.inbox;
        scopedCounts.unread += counts.unread;
        scopedCounts.starred += counts.starred;
        scopedCounts.sent += counts.sent;
        scopedCounts.drafts += counts.drafts;
        scopedCounts.archive += counts.archive;
        scopedCounts.spam += counts.spam;
        scopedCounts.trash += counts.trash;
      }
    } else {
      degradedMailboxes.push(res.reason instanceof Error ? res.reason.message : 'upstream_error');
    }
  }

  // Fetch messages from each target mailbox up to offset + limit so unified merge sort is exact
  const fetchWindow = Math.min(200, offset + limit + 1);
  const messagesSettled = await Promise.allSettled(
    targetMailboxes.map((ctx) =>
      provider.listMessages(ctx, {
        folder,
        q: params.q ?? undefined,
        unreadOnly: params.unread,
        starredOnly: params.starred,
        hasAttachment: params.hasAttachment,
        limit: fetchWindow,
        offset: 0,
      }),
    ),
  );

  const merged: MailListItem[] = [];
  let totalCount = 0;

  for (const res of messagesSettled) {
    if (res.status === 'fulfilled') {
      merged.push(...res.value.items);
      totalCount += res.value.total;
    } else {
      degradedMailboxes.push(res.reason instanceof Error ? res.reason.message : 'query_error');
    }
  }

  merged.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
  const pageItems = merged.slice(offset, offset + limit);
  const hasMore = offset + limit < merged.length || offset + limit < totalCount;
  const nextCursor = hasMore ? encodeCursorOffset(offset + limit) : null;

  return {
    data: {
      items: pageItems,
      counts: scopedCounts,
      mailboxUnread,
      mode: provider.mode,
    },
    meta: {
      nextCursor,
      hasMore,
      total: totalCount,
      ...(degradedMailboxes.length > 0
        ? { warning: `部分邮箱上游查询暂不可达（${degradedMailboxes.length} 项降级），其余邮箱已正常加载` }
        : {}),
    },
  };
}

export async function getMailMessageDetail(
  userId: string,
  compositeId: string,
  options: { loadRemoteImages?: boolean } = {},
  deps: MailServiceDeps = {},
): Promise<MailDetail> {
  const db = deps.db ?? { query };
  const provider = deps.provider ?? createMailProvider();

  const parsed = parseCompositeMailId(compositeId);
  if (!parsed) {
    throw new AppError(400, 'VALIDATION_ERROR', '无效的邮件 ID 格式');
  }

  const authorized = await loadAuthorizedMailboxesForUser(userId, db);
  const ctx = authorized.find((m) => m.mailboxId === parsed.mailboxId);
  if (!ctx) {
    throw new AppError(403, 'FORBIDDEN', '您无权查看该邮箱下的邮件内容');
  }

  let trustedSenders = new Set<string>();
  try {
    const trustedRes = await db.query<{ sender_address: string }>(
      'SELECT sender_address FROM trusted_image_senders WHERE user_id = $1',
      [userId],
    );
    trustedSenders = new Set(trustedRes.rows.map((r) => r.sender_address.toLowerCase()));
  } catch {
    // Graceful fallback if migration 0002 has not been applied yet in a dev environment
  }

  const initial = await provider.getMessageDetail(ctx, parsed.jmapEmailId, {
    allowRemoteImages: Boolean(options.loadRemoteImages),
    senderTrustedForImages: false,
  });

  const senderAddr = initial.from.address.toLowerCase();
  const isTrusted = trustedSenders.has(senderAddr);
  if (isTrusted && !options.loadRemoteImages) {
    return provider.getMessageDetail(ctx, parsed.jmapEmailId, {
      allowRemoteImages: true,
      senderTrustedForImages: true,
    });
  }

  return {
    ...initial,
    senderTrustedForImages: isTrusted,
  };
}

export async function batchUpdateMessages(
  userId: string,
  input: z.infer<typeof batchActionSchema>,
  deps: MailServiceDeps = {},
): Promise<{ updatedIds: string[]; deletedIds: string[]; action: BatchMailAction }> {
  const db = deps.db ?? { query };
  const provider = deps.provider ?? createMailProvider();

  if (input.action === 'move' && !input.targetFolder) {
    throw new AppError(400, 'VALIDATION_ERROR', '移动操作必须指定目标文件夹 targetFolder');
  }

  const authorized = await loadAuthorizedMailboxesForUser(userId, db);
  const byMailboxId = new Map(authorized.map((m) => [m.mailboxId, m]));
  const grouped = new Map<string, string[]>();

  for (const compositeId of input.ids) {
    const parsed = parseCompositeMailId(compositeId);
    if (!parsed) {
      throw new AppError(400, 'VALIDATION_ERROR', `无效的邮件 ID：${compositeId}`);
    }
    const ctx = byMailboxId.get(parsed.mailboxId);
    if (!ctx) {
      throw new AppError(403, 'FORBIDDEN', '批量操作包含未授权邮箱的邮件，已拦截');
    }
    if (ctx.status === 'suspended_archive') {
      throw new AppError(403, 'FORBIDDEN', `邮箱 ${ctx.address} 处于只读归档态，禁止修改或删除邮件`);
    }
    const list = grouped.get(ctx.mailboxId) ?? [];
    list.push(parsed.jmapEmailId);
    grouped.set(ctx.mailboxId, list);
  }

  const updatedIds: string[] = [];
  const deletedIds: string[] = [];

  for (const [mailboxId, emailIds] of grouped.entries()) {
    const ctx = byMailboxId.get(mailboxId)!;
    const res = await provider.batchUpdate(ctx, emailIds, input.action, input.targetFolder);
    updatedIds.push(...res.updatedIds.map((id) => `${mailboxId}:${id}`));
    deletedIds.push(...res.deletedIds.map((id) => `${mailboxId}:${id}`));
  }

  return { updatedIds, deletedIds, action: input.action };
}

export async function addTrustedImageSender(
  userId: string,
  senderAddress: string,
  deps: MailServiceDeps = {},
): Promise<{ senderAddress: string; trusted: boolean }> {
  const db = deps.db ?? { query };
  const normalized = senderAddress.trim().toLowerCase();

  await db.query(
    `INSERT INTO trusted_image_senders (user_id, sender_address)
     VALUES ($1, $2)
     ON CONFLICT (user_id, sender_address) DO NOTHING`,
    [userId, normalized],
  );

  return { senderAddress: normalized, trusted: true };
}

function resolveAttachmentsForSubmission(
  userId: string,
  mailboxId: string,
  attachmentIds: string[] | undefined,
  explicitAttachments: Array<{ blobId: string; filename: string; mimeType: string; sizeBytes: number }> | undefined,
  maxAttachmentBytes: number,
): Array<{ blobId: string; filename: string; mimeType: string; sizeBytes: number }> {
  const registry = getUploadedBlobRegistry();
  const resolved: Array<{ blobId: string; filename: string; mimeType: string; sizeBytes: number }> = [];

  if (explicitAttachments && explicitAttachments.length > 0) {
    for (const att of explicitAttachments) {
      resolved.push({
        blobId: att.blobId,
        filename: sanitizeAttachmentFilename(att.filename),
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
      });
    }
  } else if (attachmentIds && attachmentIds.length > 0) {
    for (const rawId of attachmentIds) {
      const meta = registry.get(`${mailboxId}:${rawId}`);
      if (!meta || meta.userId !== userId) {
        throw new AppError(403, 'FORBIDDEN', '附件引用无效或不属于当前发件邮箱');
      }
      resolved.push({
        blobId: meta.blobId,
        filename: meta.filename,
        mimeType: meta.mimeType,
        sizeBytes: meta.sizeBytes,
      });
    }
  }

  const totalBytes = resolved.reduce((sum, a) => sum + a.sizeBytes, 0);
  if (totalBytes > maxAttachmentBytes) {
    throw new AppError(
      413,
      'ATTACHMENT_SIZE_EXCEEDED',
      `附件总大小超出单封限制（上限 ${(maxAttachmentBytes / (1024 * 1024)).toFixed(0)} MiB）`,
    );
  }
  return resolved;
}

export async function saveMailDraft(
  userId: string,
  input: z.infer<typeof draftMailSchema>,
  deps: MailServiceDeps = {},
): Promise<DraftMailResponse> {
  const db = deps.db ?? { query };
  const provider = deps.provider ?? createMailProvider();
  const maxBytes = deps.maxAttachmentBytes ?? getServerEnv().mailMaxAttachmentBytes;

  const authorized = await loadAuthorizedMailboxesForUser(userId, db);
  const { ctx, resolvedFromAddress } = assertAuthorizedFromIdentity(
    authorized,
    input.fromMailboxId,
    input.fromAddress,
  );

  const attachments = resolveAttachmentsForSubmission(
    userId,
    ctx.mailboxId,
    input.attachmentIds,
    input.attachments,
    maxBytes,
  );

  const textBody = input.textBody.trim() ? input.textBody : htmlToPlainText(input.htmlBody);
  const result = await provider.saveDraft(ctx, {
    draftId: input.draftId,
    fromAddress: resolvedFromAddress,
    fromName: ctx.displayName,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    htmlBody: input.htmlBody,
    textBody,
    inReplyToMessageId: input.inReplyToMessageId,
    attachments,
  });

  return {
    draftId: result.draftId,
    mailboxId: ctx.mailboxId,
    savedAt: result.savedAt,
  };
}

export async function sendMailMessage(
  userId: string,
  actor: { email: string; ipAddress: string | null },
  input: z.infer<typeof sendMailSchema>,
  deps: MailServiceDeps = {},
): Promise<{ emailId: string; submissionId: string; fromAddress: string; sentAt: string }> {
  const db = deps.db ?? { query };
  const provider = deps.provider ?? createMailProvider();
  const maxBytes = deps.maxAttachmentBytes ?? getServerEnv().mailMaxAttachmentBytes;

  const authorized = await loadAuthorizedMailboxesForUser(userId, db);
  const { ctx, resolvedFromAddress } = assertAuthorizedFromIdentity(
    authorized,
    input.fromMailboxId,
    input.fromAddress,
  );

  if (!ctx.sendingEnabled) {
    const message =
      ctx.dnsHealth === 'red'
        ? `域名 ${ctx.domainName} 尚未通过 DNS 必需项（MX / SPF / DKIM）巡检，发信已锁定，请先在多域名管理台完成配置`
        : `域名 ${ctx.domainName} 的 DNS 必需项已通过（当前${ctx.dnsHealth === 'yellow' ? '黄灯' : '绿灯'}），但发信开关当前处于关闭状态，请先在多域名管理台手动开启发信`;
    throw new AppError(403, 'DOMAIN_DNS_NOT_READY', message, {
      domainId: ctx.domainId,
      domainName: ctx.domainName,
      dnsHealth: ctx.dnsHealth,
      lockReason: ctx.dnsHealth === 'red' ? 'dns_required_failed' : 'sending_switch_off',
    });
  }

  const attachments = resolveAttachmentsForSubmission(
    userId,
    ctx.mailboxId,
    input.attachmentIds,
    input.attachments,
    maxBytes,
  );

  const textBody = input.textBody.trim() ? input.textBody : htmlToPlainText(input.htmlBody);
  const sent = await provider.sendEmail(ctx, {
    draftId: input.draftId,
    fromAddress: resolvedFromAddress,
    fromName: ctx.displayName,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    htmlBody: input.htmlBody,
    textBody,
    inReplyToMessageId: input.inReplyToMessageId,
    attachments,
  });

  await recordAuditLog(
    {
      actorUserId: userId,
      actorEmail: actor.email,
      action: 'mail.send',
      targetType: 'mailbox',
      targetId: ctx.mailboxId,
      summary: `通过 ${resolvedFromAddress} 发送邮件至 ${input.to.join(', ')}`,
      metadata: {
        fromAddress: resolvedFromAddress,
        recipientCount: input.to.length + input.cc.length + input.bcc.length,
        attachmentCount: attachments.length,
        submissionId: sent.submissionId,
      },
      ipAddress: actor.ipAddress,
    },
    db,
  );

  return {
    emailId: `${ctx.mailboxId}:${sent.emailId}`,
    submissionId: sent.submissionId,
    fromAddress: resolvedFromAddress,
    sentAt: sent.sentAt,
  };
}

export async function uploadMailAttachment(
  userId: string,
  params: {
    mailboxId: string;
    filename: string;
    mimeType: string;
    data: Uint8Array;
    existingTotalBytes?: number;
    inline?: boolean;
  },
  deps: MailServiceDeps = {},
): Promise<UploadedAttachment> {
  const db = deps.db ?? { query };
  const provider = deps.provider ?? createMailProvider();
  const maxBytes = deps.maxAttachmentBytes ?? getServerEnv().mailMaxAttachmentBytes;

  const authorized = await loadAuthorizedMailboxesForUser(userId, db);
  const ctx = authorized.find((m) => m.mailboxId === params.mailboxId);
  if (!ctx) {
    throw new AppError(403, 'FORBIDDEN', '您无权向该邮箱上传附件');
  }
  if (ctx.status !== 'active' || !ctx.canSend) {
    throw new AppError(403, 'FORBIDDEN', '只读归档或未授权发信的邮箱禁止上传附件');
  }

  const cumulative = params.data.byteLength + Math.max(0, params.existingTotalBytes ?? 0);
  if (cumulative > maxBytes) {
    throw new AppError(
      413,
      'ATTACHMENT_SIZE_EXCEEDED',
      `单封邮件附件总大小不可超过 ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB`,
      { maxBytes, attemptedBytes: cumulative },
    );
  }

  const safeFilename = sanitizeAttachmentFilename(params.filename);
  const safeMime =
    params.mimeType?.trim() && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(params.mimeType.trim())
      ? params.mimeType.trim()
      : 'application/octet-stream';

  const uploaded = await provider.uploadBlob(ctx, params.data, safeFilename, safeMime);
  const registry = getUploadedBlobRegistry();
  registry.set(`${ctx.mailboxId}:${uploaded.blobId}`, {
    blobId: uploaded.blobId,
    mailboxId: ctx.mailboxId,
    userId,
    filename: safeFilename,
    mimeType: uploaded.mimeType,
    sizeBytes: uploaded.sizeBytes,
    createdAt: Date.now(),
  });

  return {
    id: uploaded.blobId,
    blobId: uploaded.blobId,
    mailboxId: ctx.mailboxId,
    filename: safeFilename,
    mimeType: uploaded.mimeType,
    sizeBytes: uploaded.sizeBytes,
    isDangerousExt: isDangerousAttachmentFilename(safeFilename),
    inline: Boolean(params.inline),
    downloadUrl: `/api/mail/attachments/${encodeURIComponent(ctx.mailboxId)}/${encodeURIComponent(uploaded.blobId)}?filename=${encodeURIComponent(safeFilename)}&type=${encodeURIComponent(uploaded.mimeType)}`,
  };
}

export async function downloadMailAttachment(
  userId: string,
  params: {
    mailboxId: string;
    blobId: string;
    filename?: string;
    mimeType?: string;
  },
  deps: MailServiceDeps = {},
): Promise<JmapDownloadBlobResult> {
  const db = deps.db ?? { query };
  const provider = deps.provider ?? createMailProvider();

  const authorized = await loadAuthorizedMailboxesForUser(userId, db);
  const ctx = authorized.find((m) => m.mailboxId === params.mailboxId);
  if (!ctx) {
    throw new AppError(403, 'FORBIDDEN', '您无权下载该邮箱下的附件');
  }

  const safeFallbackName = sanitizeAttachmentFilename(params.filename ?? 'attachment.bin');
  return provider.downloadBlob(
    ctx,
    params.blobId,
    safeFallbackName,
    params.mimeType || 'application/octet-stream',
  );
}
