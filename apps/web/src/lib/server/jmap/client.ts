import type {
  AuthVerificationSummary,
  BatchMailAction,
  MailDetail,
  MailFolderCounts,
  MailListItem,
  MailSseEvent,
  MailThreadMessageSummary,
  SystemFolder,
} from '@/lib/contracts';
import {
  isDangerousAttachmentFilename,
  sanitizeAttachmentFilename,
} from '@/lib/sanitize/mail-html';
import { AppError } from '@/lib/server/http';
import {
  resolveJmapEmailBody,
  type JmapBodyPart,
  type JmapBodyValue,
} from './body-resolver';
import {
  buildCompositeMailId,
  formatAttachmentItem,
  type AuthorizedMailboxContext,
  type JmapDownloadBlobResult,
  type JmapMailboxRecord,
  type JmapQueryMessagesInput,
  type JmapRawAttachment,
  type JmapSaveDraftInput,
  type JmapSendEmailInput,
  type JmapSession,
  type JmapUploadBlobResult,
  type MailProvider,
} from './types';

const JMAP_CORE = 'urn:ietf:params:jmap:core';
const JMAP_MAIL = 'urn:ietf:params:jmap:mail';
const JMAP_SUBMISSION = 'urn:ietf:params:jmap:submission';
const JMAP_PRINCIPALS = 'urn:ietf:params:jmap:principals';

export interface StalwartJmapClientConfig {
  baseUrl: string;
  authMode: 'master_user' | 'admin_basic';
  masterUser: string;
  masterPassword: string;
  adminUser: string;
  adminPassword: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

interface JmapEmailObject {
  id: string;
  threadId?: string;
  mailboxIds?: Record<string, boolean>;
  keywords?: Record<string, boolean>;
  from?: Array<{ name?: string | null; email: string }> | null;
  to?: Array<{ name?: string | null; email: string }> | null;
  cc?: Array<{ name?: string | null; email: string }> | null;
  replyTo?: Array<{ name?: string | null; email: string }> | null;
  subject?: string | null;
  preview?: string | null;
  receivedAt?: string | null;
  sentAt?: string | null;
  hasAttachment?: boolean;
  messageId?: string[] | null;
  inReplyTo?: string[] | null;
  'header:Delivered-To'?: string | null;
  'header:Authentication-Results'?: string | null;
  htmlBody?: JmapBodyPart[] | null;
  textBody?: JmapBodyPart[] | null;
  bodyStructure?: JmapBodyPart | null;
  bodyValues?: Record<string, JmapBodyValue> | null;
  attachments?: Array<{
    blobId?: string;
    name?: string | null;
    type?: string | null;
    size?: number;
    cid?: string | null;
    disposition?: string | null;
  }> | null;
}

type JmapInvocation = [string, Record<string, unknown>, string];

interface CachedSession {
  session: JmapSession;
  accountId: string;
  expiresAt: number;
}

const FOLDER_TO_JMAP_ROLE: Record<SystemFolder, string> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'drafts',
  archive: 'archive',
  spam: 'junk',
  trash: 'trash',
};

const JMAP_ROLE_TO_FOLDER: Record<string, SystemFolder> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'drafts',
  archive: 'archive',
  junk: 'spam',
  spam: 'spam',
  trash: 'trash',
};

export function parseAuthenticationResults(header: string | null | undefined): AuthVerificationSummary {
  const raw = (header ?? '').toLowerCase();
  const extract = (mech: 'spf' | 'dkim' | 'dmarc'): string | null => {
    const m = new RegExp(`\\b${mech}\\s*=\\s*(pass|fail|softfail|neutral|temperror|permerror|none)\\b`).exec(raw);
    return m?.[1] ?? null;
  };
  const spfRaw = extract('spf');
  const dkimRaw = extract('dkim');
  const dmarcRaw = extract('dmarc');

  const spf: AuthVerificationSummary['spf'] =
    spfRaw === 'pass'
      ? 'pass'
      : spfRaw === 'fail' || spfRaw === 'softfail' || spfRaw === 'permerror'
        ? 'fail'
        : spfRaw === 'neutral' || spfRaw === 'temperror'
          ? 'neutral'
          : 'none';

  const dkim: AuthVerificationSummary['dkim'] =
    dkimRaw === 'pass'
      ? 'pass'
      : dkimRaw === 'fail' || dkimRaw === 'permerror'
        ? 'fail'
        : 'none';

  const dmarc: AuthVerificationSummary['dmarc'] =
    dmarcRaw === 'pass'
      ? 'pass'
      : dmarcRaw === 'fail' || dmarcRaw === 'permerror'
        ? 'fail'
        : 'none';

  return { spf, dkim, dmarc };
}

function normalizeAddressList(
  list: Array<{ name?: string | null; email: string }> | null | undefined,
): Array<{ name?: string; address: string }> {
  if (!Array.isArray(list)) return [];
  return list
    .filter((entry) => Boolean(entry?.email))
    .map((entry) => ({
      ...(entry.name ? { name: entry.name } : {}),
      address: entry.email.trim().toLowerCase(),
    }));
}

export class StalwartJmapClient implements MailProvider {
  readonly mode = 'live' as const;
  private readonly baseUrl: string;
  private readonly authMode: 'master_user' | 'admin_basic';
  private readonly masterUser: string;
  private readonly masterPassword: string;
  private readonly adminUser: string;
  private readonly adminPassword: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly sessionCache = new Map<string, CachedSession>();

  constructor(config: StalwartJmapClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.authMode = config.authMode;
    this.masterUser = config.masterUser;
    this.masterPassword = config.masterPassword;
    this.adminUser = config.adminUser;
    this.adminPassword = config.adminPassword;
    this.fetchFn = config.fetchFn ?? fetch;
    this.timeoutMs = config.timeoutMs ?? 12_000;
  }

  private buildAuthHeader(principal: string): string {
    if (this.authMode === 'master_user') {
      // Stalwart supports Master User impersonation via "<user>*<master>:<master_pass>"
      const login = `${principal}*${this.masterUser}`;
      return `Basic ${Buffer.from(`${login}:${this.masterPassword}`).toString('base64')}`;
    }
    return `Basic ${Buffer.from(`${this.adminUser}:${this.adminPassword}`).toString('base64')}`;
  }

  private resolveAbsoluteUrl(urlOrPath: string): string {
    if (/^https?:\/\//i.test(urlOrPath)) {
      try {
        const parsed = new URL(urlOrPath);
        return `${this.baseUrl}${parsed.pathname}${parsed.search}`;
      } catch {
        return urlOrPath;
      }
    }
    if (urlOrPath.startsWith('/')) return `${this.baseUrl}${urlOrPath}`;
    return `${this.baseUrl}/${urlOrPath}`;
  }

  private async resolvePrincipalAccountId(
    session: JmapSession,
    adminAccountId: string,
    principal: string,
    signal: AbortSignal,
  ): Promise<string> {
    const target = principal.trim().toLowerCase();

    if (session.accounts) {
      for (const [id, acc] of Object.entries(session.accounts)) {
        if (acc?.name?.trim().toLowerCase() === target) {
          return id;
        }
      }
    }

    const apiUrl = this.resolveAbsoluteUrl(session.apiUrl);
    const resp = await this.fetchFn(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: this.buildAuthHeader(principal),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        using: [JMAP_CORE, JMAP_PRINCIPALS],
        methodCalls: [['Principal/get', { accountId: adminAccountId, ids: null }, 'p0']],
      }),
      signal,
    });

    if (!resp.ok) {
      throw new AppError(
        502,
        'UPSTREAM_STALWART_ERROR',
        `查询 Stalwart JMAP 账号映射失败（HTTP ${resp.status}）`,
      );
    }

    const payload = (await resp.json()) as { methodResponses?: JmapInvocation[] };
    const responses = payload.methodResponses ?? [];
    const principalRes = responses.find((r) => r[2] === 'p0');
    if (!principalRes || principalRes[0] === 'error') {
      throw new AppError(
        502,
        'UPSTREAM_STALWART_ERROR',
        `Stalwart JMAP Principal/get 失败：${String(principalRes?.[1]?.description ?? 'unknown')}`,
      );
    }

    const list =
      (principalRes[1]?.list as
        | Array<{ id?: string; name?: string | null; email?: string | null }>
        | undefined) ?? [];
    const matched = list.find(
      (item) =>
        item.name?.trim().toLowerCase() === target || item.email?.trim().toLowerCase() === target,
    );
    if (!matched?.id) {
      throw new AppError(
        404,
        'NOT_FOUND',
        `Stalwart JMAP 中未找到目标邮箱账号：${principal}`,
      );
    }
    return matched.id;
  }

  async getSession(principal: string): Promise<{ session: JmapSession; accountId: string }> {
    const cached = this.sessionCache.get(principal);
    if (cached && cached.expiresAt > Date.now()) {
      return { session: cached.session, accountId: cached.accountId };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await this.fetchFn(`${this.baseUrl}/.well-known/jmap`, {
        method: 'GET',
        headers: {
          Authorization: this.buildAuthHeader(principal),
          Accept: 'application/json',
        },
        signal: controller.signal,
      });

      if (!resp.ok) {
        throw new AppError(
          502,
          'UPSTREAM_STALWART_ERROR',
          `连接 Stalwart JMAP 会话失败（HTTP ${resp.status}）`,
        );
      }

      const session = (await resp.json()) as JmapSession;
      const primaryAccountId =
        session.primaryAccounts?.[JMAP_MAIL] ??
        Object.values(session.primaryAccounts ?? {})[0];
      if (!primaryAccountId || !session.apiUrl) {
        throw new AppError(502, 'UPSTREAM_STALWART_ERROR', 'Stalwart JMAP 会话响应缺少 primaryAccount');
      }

      const accountId =
        this.authMode === 'admin_basic'
          ? await this.resolvePrincipalAccountId(session, primaryAccountId, principal, controller.signal)
          : primaryAccountId;

      this.sessionCache.set(principal, {
        session,
        accountId,
        expiresAt: Date.now() + 5 * 60_000,
      });
      return { session, accountId };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        502,
        'UPSTREAM_STALWART_ERROR',
        `无法访问树莓派 Stalwart JMAP 服务：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async jmapCall(
    principal: string,
    methodCalls: JmapInvocation[],
    using: string[] = [JMAP_CORE, JMAP_MAIL],
  ): Promise<{ session: JmapSession; accountId: string; responses: JmapInvocation[] }> {
    const { session, accountId } = await this.getSession(principal);
    const apiUrl = this.resolveAbsoluteUrl(session.apiUrl);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await this.fetchFn(apiUrl, {
        method: 'POST',
        headers: {
          Authorization: this.buildAuthHeader(principal),
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ using, methodCalls }),
        signal: controller.signal,
      });

      if (!resp.ok) {
        throw new AppError(
          502,
          'UPSTREAM_STALWART_ERROR',
          `Stalwart JMAP 请求失败（HTTP ${resp.status}）`,
        );
      }

      const payload = (await resp.json()) as { methodResponses?: JmapInvocation[] };
      const responses = payload.methodResponses ?? [];
      for (const [name, args] of responses) {
        if (name === 'error') {
          const errType = String(args?.type ?? 'unknownError');
          const desc = String(args?.description ?? errType);
          throw new AppError(502, 'UPSTREAM_STALWART_ERROR', `Stalwart JMAP 错误：${desc}`);
        }
      }
      return { session, accountId, responses };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        502,
        'UPSTREAM_STALWART_ERROR',
        `调用 Stalwart JMAP 接口异常：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async getMailboxes(principal: string): Promise<{
    accountId: string;
    mailboxes: JmapMailboxRecord[];
    byFolder: Partial<Record<SystemFolder, JmapMailboxRecord>>;
    idToFolder: Map<string, SystemFolder>;
  }> {
    const { accountId } = await this.getSession(principal);
    const { responses } = await this.jmapCall(principal, [
      ['Mailbox/get', { accountId, properties: ['id', 'name', 'role', 'totalEmails', 'unreadEmails'] }, 'm0'],
    ]);
    const list = (responses[0]?.[1]?.list as JmapMailboxRecord[] | undefined) ?? [];
    const byFolder: Partial<Record<SystemFolder, JmapMailboxRecord>> = {};
    const idToFolder = new Map<string, SystemFolder>();

    for (const m of list) {
      const roleKey = (m.role ?? m.name ?? '').toLowerCase();
      const folder = JMAP_ROLE_TO_FOLDER[roleKey];
      if (folder) {
        if (!byFolder[folder]) byFolder[folder] = m;
        idToFolder.set(m.id, folder);
      }
    }
    return { accountId, mailboxes: list, byFolder, idToFolder };
  }

  private resolveFolderForEmail(
    mailboxIds: Record<string, boolean> | undefined,
    idToFolder: Map<string, SystemFolder>,
  ): SystemFolder {
    if (!mailboxIds) return 'inbox';
    for (const id of Object.keys(mailboxIds)) {
      if (mailboxIds[id]) {
        const folder = idToFolder.get(id);
        if (folder) return folder;
      }
    }
    return 'inbox';
  }

  private toMailListItem(
    ctx: AuthorizedMailboxContext,
    email: JmapEmailObject,
    idToFolder: Map<string, SystemFolder>,
    messageCount = 1,
  ): MailListItem {
    const fromFirst = normalizeAddressList(email.from)[0] ?? { address: 'unknown@invalid' };
    const toList = normalizeAddressList(email.to);
    const keywords = email.keywords ?? {};
    const isUnread = !keywords['$seen'];
    const isStarred = Boolean(keywords['$flagged']);
    const folder = this.resolveFolderForEmail(email.mailboxIds, idToFolder);
    const labels = Object.keys(keywords).filter((k) => !k.startsWith('$'));

    return {
      id: buildCompositeMailId(ctx.mailboxId, email.id),
      threadId: buildCompositeMailId(ctx.mailboxId, email.threadId ?? email.id),
      mailboxId: ctx.mailboxId,
      mailboxAddress: ctx.address,
      domainId: ctx.domainId,
      domainName: ctx.domainName,
      domainBadgeColor: ctx.domainBadgeColor,
      from: fromFirst,
      to: toList,
      subject: email.subject?.trim() || '（无主题）',
      preview: (email.preview ?? '').slice(0, 160),
      receivedAt: email.receivedAt ?? email.sentAt ?? new Date().toISOString(),
      isUnread,
      isStarred,
      hasAttachment: Boolean(email.hasAttachment),
      messageCount,
      labels,
      folder,
    };
  }

  async getFolderCounts(ctx: AuthorizedMailboxContext): Promise<MailFolderCounts> {
    const { accountId, byFolder } = await this.getMailboxes(ctx.stalwartPrincipalName);
    const { responses } = await this.jmapCall(ctx.stalwartPrincipalName, [
      [
        'Email/query',
        {
          accountId,
          filter: { hasKeyword: '$flagged' },
          limit: 0,
          calculateTotal: true,
        },
        's0',
      ],
    ]);
    const starred = Number(responses[0]?.[1]?.total ?? 0);

    return {
      inbox: byFolder.inbox?.totalEmails ?? 0,
      unread: byFolder.inbox?.unreadEmails ?? 0,
      starred,
      sent: byFolder.sent?.totalEmails ?? 0,
      drafts: byFolder.drafts?.totalEmails ?? 0,
      archive: byFolder.archive?.totalEmails ?? 0,
      spam: byFolder.spam?.totalEmails ?? 0,
      trash: byFolder.trash?.totalEmails ?? 0,
    };
  }

  async listMessages(
    ctx: AuthorizedMailboxContext,
    input: JmapQueryMessagesInput,
  ): Promise<{ items: MailListItem[]; total: number }> {
    const { accountId, byFolder, idToFolder } = await this.getMailboxes(ctx.stalwartPrincipalName);
    const filter: Record<string, unknown> = {};

    const targetMbx = byFolder[input.folder];
    if (targetMbx) {
      filter.inMailbox = targetMbx.id;
    } else if (input.folder === 'drafts') {
      filter.hasKeyword = '$draft';
    }

    if (input.unreadOnly) {
      filter.notKeyword = '$seen';
    }
    if (input.starredOnly) {
      filter.hasKeyword = '$flagged';
    }
    if (input.hasAttachment) {
      filter.hasAttachment = true;
    }
    if (input.q?.trim()) {
      const parsed = parseSearchQueryText(input.q);
      if (parsed.from) filter.from = parsed.from;
      if (parsed.hasAttachment) filter.hasAttachment = true;
      if (parsed.unreadOnly) filter.notKeyword = '$seen';
      if (parsed.after) filter.after = parsed.after;
      if (parsed.freeText) filter.text = parsed.freeText;
    }

    const { responses } = await this.jmapCall(ctx.stalwartPrincipalName, [
      [
        'Email/query',
        {
          accountId,
          filter,
          sort: [{ property: 'receivedAt', isAscending: false }],
          position: input.offset ?? 0,
          limit: input.limit,
          calculateTotal: true,
        },
        'q0',
      ],
      [
        'Email/get',
        {
          accountId,
          '#ids': { resultOf: 'q0', name: 'Email/query', path: '/ids' },
          properties: [
            'id',
            'threadId',
            'mailboxIds',
            'keywords',
            'from',
            'to',
            'subject',
            'preview',
            'receivedAt',
            'sentAt',
            'hasAttachment',
          ],
        },
        'g0',
      ],
    ]);

    const queryResult = responses.find((r) => r[2] === 'q0')?.[1] ?? {};
    const getResult = responses.find((r) => r[2] === 'g0')?.[1] ?? {};
    const list = (getResult.list as JmapEmailObject[] | undefined) ?? [];
    const total = Number(queryResult.total ?? list.length);

    return {
      items: list.map((email) => this.toMailListItem(ctx, email, idToFolder)),
      total,
    };
  }

  async getMessageDetail(
    ctx: AuthorizedMailboxContext,
    jmapEmailId: string,
    options: { allowRemoteImages: boolean; senderTrustedForImages: boolean },
  ): Promise<MailDetail> {
    const { accountId, idToFolder } = await this.getMailboxes(ctx.stalwartPrincipalName);
    const { responses } = await this.jmapCall(ctx.stalwartPrincipalName, [
      [
        'Email/get',
        {
          accountId,
          ids: [jmapEmailId],
          properties: [
            'id',
            'threadId',
            'mailboxIds',
            'keywords',
            'from',
            'to',
            'cc',
            'replyTo',
            'subject',
            'preview',
            'receivedAt',
            'sentAt',
            'hasAttachment',
            'messageId',
            'inReplyTo',
            'header:Delivered-To',
            'header:Authentication-Results',
            'htmlBody',
            'textBody',
            'bodyStructure',
            'bodyValues',
            'attachments',
          ],
          bodyProperties: [
            'partId',
            'blobId',
            'size',
            'name',
            'type',
            'charset',
            'disposition',
            'cid',
            'subParts',
          ],
          fetchHTMLBodyValues: true,
          fetchTextBodyValues: true,
          maxBodyValueBytes: 524_288,
        },
        'e0',
      ],
    ]);

    const list = (responses[0]?.[1]?.list as JmapEmailObject[] | undefined) ?? [];
    const email = list[0];
    if (!email) {
      throw new AppError(404, 'NOT_FOUND', '未找到指定的邮件');
    }

    // Fetch thread siblings if threadId is present
    let threadMessages: MailThreadMessageSummary[] | undefined;
    if (email.threadId) {
      try {
        const threadRes = await this.jmapCall(ctx.stalwartPrincipalName, [
          ['Thread/get', { accountId, ids: [email.threadId] }, 't0'],
          [
            'Email/get',
            {
              accountId,
              '#ids': { resultOf: 't0', name: 'Thread/get', path: '/list/*/emailIds' },
              properties: ['id', 'from', 'to', 'cc', 'subject', 'preview', 'receivedAt', 'keywords', 'hasAttachment'],
            },
            'te0',
          ],
        ]);
        const tEmails =
          (threadRes.responses.find((r) => r[2] === 'te0')?.[1]?.list as JmapEmailObject[] | undefined) ?? [];
        if (tEmails.length > 0) {
          threadMessages = tEmails
            .sort((a, b) => (a.receivedAt ?? '').localeCompare(b.receivedAt ?? ''))
            .map((te) => ({
              id: buildCompositeMailId(ctx.mailboxId, te.id),
              from: normalizeAddressList(te.from)[0] ?? { address: 'unknown@invalid' },
              to: normalizeAddressList(te.to),
              cc: normalizeAddressList(te.cc),
              subject: te.subject?.trim() || '（无主题）',
              preview: (te.preview ?? '').slice(0, 160),
              receivedAt: te.receivedAt ?? new Date().toISOString(),
              isUnread: !(te.keywords ?? {})['$seen'],
              hasAttachment: Boolean(te.hasAttachment),
            }));
        }
      } catch {
        // Thread sibling lookup is best-effort
      }
    }

    const base = this.toMailListItem(ctx, email, idToFolder, threadMessages?.length ?? 1);
    const allowImages = options.allowRemoteImages || options.senderTrustedForImages;
    const resolvedBody = await resolveJmapEmailBody(email, {
      allowRemoteImages: allowImages,
      downloadBlobBytes: async (blobId, filename, mimeType) =>
        this.downloadBlobBytesSafe(ctx, blobId, filename, mimeType, 2 * 1024 * 1024),
    });

    const deliveredToRaw = (email['header:Delivered-To'] ?? '').trim().toLowerCase();
    const matchedOwnRecipient =
      base.to.find(
        (t) =>
          t.address === ctx.address.toLowerCase() ||
          ctx.aliases.map((a) => a.toLowerCase()).includes(t.address),
      )?.address ?? ctx.address;

    const rawAttachments: JmapRawAttachment[] = (email.attachments ?? [])
      .filter((att) => Boolean(att.blobId))
      .map((att) => ({
        blobId: String(att.blobId),
        filename: sanitizeAttachmentFilename(att.name ?? 'attachment.bin'),
        mimeType: att.type ?? 'application/octet-stream',
        sizeBytes: Number(att.size ?? 0),
        cid: att.cid ?? null,
      }));

    return {
      ...base,
      cc: normalizeAddressList(email.cc),
      replyTo: normalizeAddressList(email.replyTo)[0] ?? null,
      deliveredTo: deliveredToRaw || matchedOwnRecipient,
      messageIdHeader: email.messageId?.[0],
      inReplyTo: email.inReplyTo?.[0] ?? null,
      authVerification: parseAuthenticationResults(email['header:Authentication-Results']),
      sanitizedHtml: resolvedBody.sanitizedHtml,
      plainText: resolvedBody.plainText,
      blockedRemoteImageCount: resolvedBody.blockedRemoteImageCount,
      senderTrustedForImages: options.senderTrustedForImages,
      attachments: rawAttachments.map((att) =>
        formatAttachmentItem(ctx.mailboxId, att, isDangerousAttachmentFilename(att.filename)),
      ),
      ...(threadMessages ? { threadMessages } : {}),
    };
  }

  private async downloadBlobBytesSafe(
    ctx: AuthorizedMailboxContext,
    blobId: string,
    filename: string,
    mimeType: string,
    maxBytes: number,
  ): Promise<Uint8Array | null> {
    try {
      const downloaded = await this.downloadBlob(ctx, blobId, filename, mimeType);
      if (downloaded.sizeBytes !== undefined && downloaded.sizeBytes > maxBytes) {
        await downloaded.stream.cancel().catch(() => {});
        return null;
      }
      const reader = downloaded.stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged;
    } catch {
      return null;
    }
  }

  async batchUpdate(
    ctx: AuthorizedMailboxContext,
    jmapEmailIds: string[],
    action: BatchMailAction,
    targetFolder?: SystemFolder,
  ): Promise<{ updatedIds: string[]; deletedIds: string[] }> {
    if (jmapEmailIds.length === 0) return { updatedIds: [], deletedIds: [] };
    const { accountId, byFolder } = await this.getMailboxes(ctx.stalwartPrincipalName);

    if (action === 'delete_forever') {
      await this.jmapCall(ctx.stalwartPrincipalName, [
        ['Email/set', { accountId, destroy: jmapEmailIds }, 'd0'],
      ]);
      return { updatedIds: [], deletedIds: jmapEmailIds };
    }

    const updateMap: Record<string, Record<string, unknown>> = {};
    for (const id of jmapEmailIds) {
      if (action === 'mark_read') {
        updateMap[id] = { 'keywords/$seen': true };
      } else if (action === 'mark_unread') {
        updateMap[id] = { 'keywords/$seen': null };
      } else if (action === 'star') {
        updateMap[id] = { 'keywords/$flagged': true };
      } else if (action === 'unstar') {
        updateMap[id] = { 'keywords/$flagged': null };
      } else {
        const destFolder: SystemFolder =
          action === 'archive'
            ? 'archive'
            : action === 'trash'
              ? 'trash'
              : action === 'spam'
                ? 'spam'
                : (targetFolder ?? 'inbox');
        const destMbx = byFolder[destFolder];
        if (!destMbx) {
          throw new AppError(
            502,
            'UPSTREAM_STALWART_ERROR',
            `Stalwart 邮箱中缺少目标文件夹：${FOLDER_TO_JMAP_ROLE[destFolder]}`,
          );
        }
        updateMap[id] = { mailboxIds: { [destMbx.id]: true } };
      }
    }

    await this.jmapCall(ctx.stalwartPrincipalName, [
      ['Email/set', { accountId, update: updateMap }, 'u0'],
    ]);
    return { updatedIds: jmapEmailIds, deletedIds: [] };
  }

  private buildJmapCreateEmailObject(
    draftMailboxId: string,
    input: JmapSaveDraftInput,
    isDraft: boolean,
  ): Record<string, unknown> {
    const htmlPartId = 'html_part';
    const textPartId = 'text_part';
    return {
      mailboxIds: { [draftMailboxId]: true },
      keywords: isDraft ? { $draft: true, $seen: true } : { $seen: true },
      from: [{ ...(input.fromName ? { name: input.fromName } : {}), email: input.fromAddress }],
      to: input.to.map((email) => ({ email })),
      ...(input.cc.length > 0 ? { cc: input.cc.map((email) => ({ email })) } : {}),
      ...(input.bcc.length > 0 ? { bcc: input.bcc.map((email) => ({ email })) } : {}),
      subject: input.subject,
      ...(input.inReplyToMessageId ? { inReplyTo: [input.inReplyToMessageId] } : {}),
      bodyValues: {
        [textPartId]: { value: input.textBody },
        [htmlPartId]: { value: input.htmlBody },
      },
      textBody: [{ partId: textPartId, type: 'text/plain' }],
      htmlBody: [{ partId: htmlPartId, type: 'text/html' }],
      ...(input.attachments && input.attachments.length > 0
        ? {
            attachments: input.attachments.map((att) => ({
              blobId: att.blobId,
              name: att.filename,
              type: att.mimeType,
              disposition: 'attachment',
            })),
          }
        : {}),
    };
  }

  async saveDraft(
    ctx: AuthorizedMailboxContext,
    input: JmapSaveDraftInput,
  ): Promise<{ draftId: string; savedAt: string }> {
    const { accountId, byFolder } = await this.getMailboxes(ctx.stalwartPrincipalName);
    const draftsMbx = byFolder.drafts ?? byFolder.inbox;
    if (!draftsMbx) {
      throw new AppError(502, 'UPSTREAM_STALWART_ERROR', 'Stalwart 中未找到草稿箱');
    }

    const emailObj = this.buildJmapCreateEmailObject(draftsMbx.id, input, true);
    const { responses } = await this.jmapCall(ctx.stalwartPrincipalName, [
      [
        'Email/set',
        {
          accountId,
          create: { draft_new: emailObj },
          ...(input.draftId ? { destroy: [input.draftId] } : {}),
        },
        'dr0',
      ],
    ]);

    const created = responses[0]?.[1]?.created as Record<string, { id: string }> | undefined;
    const newId = created?.draft_new?.id;
    if (!newId) {
      throw new AppError(502, 'UPSTREAM_STALWART_ERROR', '保存草稿至 Stalwart 失败');
    }
    return { draftId: newId, savedAt: new Date().toISOString() };
  }

  async sendEmail(
    ctx: AuthorizedMailboxContext,
    input: JmapSendEmailInput,
  ): Promise<{ emailId: string; submissionId: string; sentAt: string }> {
    const { accountId, byFolder } = await this.getMailboxes(ctx.stalwartPrincipalName);
    const draftsMbx = byFolder.drafts ?? byFolder.inbox;
    const sentMbx = byFolder.sent ?? byFolder.inbox;
    if (!draftsMbx || !sentMbx) {
      throw new AppError(502, 'UPSTREAM_STALWART_ERROR', 'Stalwart 邮箱缺少发件所需系统文件夹');
    }

    // Lookup matching JMAP identity
    const idRes = await this.jmapCall(
      ctx.stalwartPrincipalName,
      [['Identity/get', { accountId }, 'id0']],
      [JMAP_CORE, JMAP_MAIL, JMAP_SUBMISSION],
    );
    const identities = (idRes.responses[0]?.[1]?.list as Array<{ id: string; email: string }> | undefined) ?? [];
    const matchedIdentity =
      identities.find((i) => i.email.toLowerCase() === input.fromAddress.toLowerCase()) ??
      identities[0];

    const allRcpt = Array.from(new Set([...input.to, ...input.cc, ...input.bcc]));
    const emailObj = this.buildJmapCreateEmailObject(draftsMbx.id, input, true);

    const submissionObj: Record<string, unknown> = {
      emailId: '#send_email',
      envelope: {
        mailFrom: { email: input.fromAddress },
        rcptTo: allRcpt.map((email) => ({ email })),
      },
      ...(matchedIdentity ? { identityId: matchedIdentity.id } : {}),
    };

    const { responses } = await this.jmapCall(
      ctx.stalwartPrincipalName,
      [
        [
          'Email/set',
          {
            accountId,
            create: { send_email: emailObj },
            ...(input.draftId ? { destroy: [input.draftId] } : {}),
          },
          'e0',
        ],
        [
          'EmailSubmission/set',
          {
            accountId,
            create: { sub0: submissionObj },
            onSuccessUpdateEmail: {
              '#sub0': {
                mailboxIds: { [sentMbx.id]: true },
                'keywords/$draft': null,
                'keywords/$seen': true,
              },
            },
          },
          's0',
        ],
      ],
      [JMAP_CORE, JMAP_MAIL, JMAP_SUBMISSION],
    );

    const createdEmail = (responses.find((r) => r[2] === 'e0')?.[1]?.created as Record<string, { id: string }> | undefined)?.send_email;
    const createdSub = (responses.find((r) => r[2] === 's0')?.[1]?.created as Record<string, { id: string }> | undefined)?.sub0;

    if (!createdEmail?.id || !createdSub?.id) {
      throw new AppError(502, 'UPSTREAM_STALWART_ERROR', '通过 Stalwart 提交发信失败，请检查发信通道状态');
    }

    return {
      emailId: createdEmail.id,
      submissionId: createdSub.id,
      sentAt: new Date().toISOString(),
    };
  }

  async uploadBlob(
    ctx: AuthorizedMailboxContext,
    data: Uint8Array,
    _filename: string,
    mimeType: string,
  ): Promise<JmapUploadBlobResult> {
    const { session, accountId } = await this.getSession(ctx.stalwartPrincipalName);
    const uploadUrl = this.resolveAbsoluteUrl(
      session.uploadUrl.replace('{accountId}', encodeURIComponent(accountId)),
    );

    const resp = await this.fetchFn(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: this.buildAuthHeader(ctx.stalwartPrincipalName),
        'Content-Type': mimeType || 'application/octet-stream',
      },
      body: Buffer.from(data),
    });

    if (!resp.ok) {
      throw new AppError(
        502,
        'UPSTREAM_STALWART_ERROR',
        `上传附件至 Stalwart 失败（HTTP ${resp.status}）`,
      );
    }

    const json = (await resp.json()) as { blobId?: string; type?: string; size?: number };
    if (!json.blobId) {
      throw new AppError(502, 'UPSTREAM_STALWART_ERROR', 'Stalwart 上传响应缺少 blobId');
    }
    return {
      blobId: json.blobId,
      mimeType: json.type ?? mimeType,
      sizeBytes: Number(json.size ?? data.byteLength),
    };
  }

  async downloadBlob(
    ctx: AuthorizedMailboxContext,
    blobId: string,
    fallbackFilename = 'attachment.bin',
    fallbackMimeType = 'application/octet-stream',
  ): Promise<JmapDownloadBlobResult> {
    const { session, accountId } = await this.getSession(ctx.stalwartPrincipalName);
    const safeName = sanitizeAttachmentFilename(fallbackFilename);
    const downloadUrl = this.resolveAbsoluteUrl(
      session.downloadUrl
        .replace('{accountId}', encodeURIComponent(accountId))
        .replace('{blobId}', encodeURIComponent(blobId))
        .replace('{name}', encodeURIComponent(safeName))
        .replace('{type}', encodeURIComponent(fallbackMimeType)),
    );

    const resp = await this.fetchFn(downloadUrl, {
      method: 'GET',
      headers: {
        Authorization: this.buildAuthHeader(ctx.stalwartPrincipalName),
      },
    });

    if (resp.status === 404) {
      throw new AppError(404, 'NOT_FOUND', '未找到指定的附件');
    }
    if (!resp.ok || !resp.body) {
      throw new AppError(
        502,
        'UPSTREAM_STALWART_ERROR',
        `从 Stalwart 下载附件失败（HTTP ${resp.status}）`,
      );
    }

    const lenHeader = resp.headers.get('content-length');
    return {
      stream: resp.body,
      mimeType: resp.headers.get('content-type') || fallbackMimeType,
      filename: safeName,
      sizeBytes: lenHeader ? Number(lenHeader) : undefined,
    };
  }

  async subscribe(
    contexts: AuthorizedMailboxContext[],
    signal: AbortSignal,
    onEvent: (event: Exclude<MailSseEvent, { event: 'hello' | 'heartbeat' }>) => void,
  ): Promise<() => void> {
    const controllers: AbortController[] = [];

    const startForMailbox = async (ctx: AuthorizedMailboxContext) => {
      const localAbort = new AbortController();
      controllers.push(localAbort);
      const onParentAbort = () => localAbort.abort();
      signal.addEventListener('abort', onParentAbort, { once: true });

      try {
        const { session, accountId } = await this.getSession(ctx.stalwartPrincipalName);
        if (!session.eventSourceUrl || localAbort.signal.aborted) return;

        // Track last Email state to compute incremental diffs
        const initStateRes = await this.jmapCall(ctx.stalwartPrincipalName, [
          ['Email/query', { accountId, limit: 1 }, 'st0'],
        ]);
        let lastEmailState = String(initStateRes.responses[0]?.[1]?.queryState ?? '');
        const { idToFolder } = await this.getMailboxes(ctx.stalwartPrincipalName);

        const esUrl = this.resolveAbsoluteUrl(
          session.eventSourceUrl
            .replace('{types}', 'Email,Mailbox')
            .replace('{closeafter}', 'no')
            .replace('{ping}', '25'),
        );

        const resp = await this.fetchFn(esUrl, {
          method: 'GET',
          headers: {
            Authorization: this.buildAuthHeader(ctx.stalwartPrincipalName),
            Accept: 'text/event-stream',
          },
          signal: localAbort.signal,
        });
        if (!resp.ok || !resp.body) return;

        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!localAbort.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            const dataLines = frame
              .split(/\r?\n/)
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim());
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join('\n')) as {
                changed?: Record<string, { Email?: string }>;
              };
              const nextState = parsed.changed?.[accountId]?.Email;
              if (!nextState || nextState === lastEmailState) continue;

              if (lastEmailState) {
                const diff = await this.jmapCall(ctx.stalwartPrincipalName, [
                  ['Email/changes', { accountId, sinceState: lastEmailState, maxChanges: 20 }, 'c0'],
                  [
                    'Email/get',
                    {
                      accountId,
                      '#ids': { resultOf: 'c0', name: 'Email/changes', path: '/created' },
                      properties: [
                        'id',
                        'threadId',
                        'mailboxIds',
                        'keywords',
                        'from',
                        'to',
                        'subject',
                        'preview',
                        'receivedAt',
                        'hasAttachment',
                      ],
                    },
                    'cg0',
                  ],
                ]);
                const changes = diff.responses.find((r) => r[2] === 'c0')?.[1] ?? {};
                const createdEmails =
                  (diff.responses.find((r) => r[2] === 'cg0')?.[1]?.list as JmapEmailObject[] | undefined) ?? [];

                for (const email of createdEmails) {
                  const listItem = this.toMailListItem(ctx, email, idToFolder);
                  onEvent({
                    event: 'email.created',
                    data: {
                      message: listItem,
                      unreadDelta: listItem.isUnread ? 1 : 0,
                      mailboxId: ctx.mailboxId,
                      domainId: ctx.domainId,
                    },
                  });
                }

                const updatedIds = (changes.updated as string[] | undefined) ?? [];
                for (const uid of updatedIds) {
                  onEvent({
                    event: 'email.updated',
                    data: {
                      id: buildCompositeMailId(ctx.mailboxId, uid),
                      mailboxId: ctx.mailboxId,
                    },
                  });
                }

                const destroyedIds = (changes.destroyed as string[] | undefined) ?? [];
                for (const did of destroyedIds) {
                  onEvent({
                    event: 'email.updated',
                    data: {
                      id: buildCompositeMailId(ctx.mailboxId, did),
                      mailboxId: ctx.mailboxId,
                      deleted: true,
                    },
                  });
                }
              }
              lastEmailState = nextState;
            } catch {
              // Ignore malformed keepalive frames
            }
          }
        }
      } catch {
        // Upstream disconnect; client SSE hook will reconnect with backoff
      } finally {
        signal.removeEventListener('abort', onParentAbort);
      }
    };

    for (const ctx of contexts) {
      void startForMailbox(ctx);
    }

    return () => {
      for (const c of controllers) c.abort();
    };
  }
}

export interface ParsedSearchQuery {
  domain?: string;
  from?: string;
  hasAttachment?: boolean;
  unreadOnly?: boolean;
  after?: string;
  freeText: string;
}

export function parseSearchQueryText(q: string): ParsedSearchQuery {
  const result: ParsedSearchQuery = { freeText: '' };
  const remaining: string[] = [];
  const tokens = q.trim().split(/\s+/).filter(Boolean);

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower.startsWith('domain:') && tok.length > 7) {
      result.domain = tok.slice(7).toLowerCase();
    } else if (lower.startsWith('from:') && tok.length > 5) {
      result.from = tok.slice(5).toLowerCase();
    } else if (lower === 'has:attachment') {
      result.hasAttachment = true;
    } else if (lower === 'is:unread') {
      result.unreadOnly = true;
    } else if (lower.startsWith('after:') && tok.length > 6) {
      const candidate = tok.slice(6);
      const parsedDate = Date.parse(candidate);
      if (!Number.isNaN(parsedDate)) {
        result.after = new Date(parsedDate).toISOString();
      }
    } else {
      remaining.push(tok);
    }
  }

  result.freeText = remaining.join(' ');
  return result;
}
