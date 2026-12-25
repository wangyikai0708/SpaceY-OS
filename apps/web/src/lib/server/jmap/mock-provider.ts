import { EventEmitter } from 'node:events';
import type {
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
  plainTextToSafeHtml,
  sanitizeAttachmentFilename,
} from '@/lib/sanitize/mail-html';
import { AppError } from '@/lib/server/http';
import { sanitizeEmailHtmlServer } from '@/lib/server/sanitize-html';
import { parseSearchQueryText } from './client';
import {
  buildCompositeMailId,
  formatAttachmentItem,
  type AuthorizedMailboxContext,
  type JmapDownloadBlobResult,
  type JmapMailboxMessage,
  type JmapQueryMessagesInput,
  type JmapSaveDraftInput,
  type JmapSendEmailInput,
  type JmapUploadBlobResult,
  type MailProvider,
} from './types';

interface StoredBlob {
  blobId: string;
  mailboxId: string;
  filename: string;
  mimeType: string;
  data: Uint8Array;
}

/**
 * In-memory JMAP provider for local development (`STALWART_JMAP_MODE=mock`)
 * and automated unit/integration tests without a live Raspberry Pi Stalwart server.
 */
export class MockJmapProvider implements MailProvider {
  readonly mode = 'mock' as const;
  private readonly mailboxMessages = new Map<string, JmapMailboxMessage[]>();
  private readonly blobs = new Map<string, StoredBlob>();
  private readonly events = new EventEmitter();
  private seq = 1000;

  constructor(options?: { disableDefaultSeed?: boolean }) {
    this.disableDefaultSeed = Boolean(options?.disableDefaultSeed);
    this.events.setMaxListeners(100);
  }

  private readonly disableDefaultSeed: boolean;

  reset(): void {
    this.mailboxMessages.clear();
    this.blobs.clear();
    this.seq = 1000;
  }

  seedMessagesForMailbox(mailboxId: string, messages: JmapMailboxMessage[]): void {
    this.mailboxMessages.set(mailboxId, [...messages]);
  }

  seedBlob(blob: StoredBlob): void {
    this.blobs.set(`${blob.mailboxId}:${blob.blobId}`, blob);
  }

  /**
   * Simulates an incoming email arriving via Stalwart and broadcasts SSE `email.created`.
   */
  injectIncomingMessage(ctx: AuthorizedMailboxContext, message: JmapMailboxMessage): MailListItem {
    const list = this.ensureMailboxList(ctx);
    list.unshift(message);
    const listItem = this.toMailListItem(ctx, message, list);
    this.events.emit(`mailbox:${ctx.mailboxId}`, {
      event: 'email.created',
      data: {
        message: listItem,
        unreadDelta: listItem.isUnread ? 1 : 0,
        mailboxId: ctx.mailboxId,
        domainId: ctx.domainId,
      },
    } satisfies Exclude<MailSseEvent, { event: 'hello' | 'heartbeat' }>);
    return listItem;
  }

  private ensureMailboxList(ctx: AuthorizedMailboxContext): JmapMailboxMessage[] {
    let list = this.mailboxMessages.get(ctx.mailboxId);
    if (list) return list;

    list = [];
    this.mailboxMessages.set(ctx.mailboxId, list);
    if (this.disableDefaultSeed) {
      return list;
    }

    const now = Date.now();
    const aliasTarget = ctx.aliases[0] ?? ctx.address;
    const blobPdfId = `blob_pdf_${ctx.mailboxId.slice(0, 6)}`;
    const blobDangerId = `blob_js_${ctx.mailboxId.slice(0, 6)}`;

    this.seedBlob({
      blobId: blobPdfId,
      mailboxId: ctx.mailboxId,
      filename: `${ctx.domainName}-design-brief.txt`,
      mimeType: 'text/plain; charset=utf-8',
      data: new TextEncoder().encode(
        `SpaceY-OS 多域名邮箱示例附件\n所属域名：${ctx.domainName}\n归属账号：${ctx.address}\n`,
      ),
    });
    this.seedBlob({
      blobId: blobDangerId,
      mailboxId: ctx.mailboxId,
      filename: 'invoice-helper.js',
      mimeType: 'application/javascript',
      data: new TextEncoder().encode('// demo dangerous extension attachment\nconsole.log("safe");\n'),
    });

    list.push(
      {
        jmapEmailId: `M-${ctx.mailboxId.slice(0, 4)}-01`,
        threadId: `T-${ctx.mailboxId.slice(0, 4)}-01`,
        folder: 'inbox',
        from: { name: 'Alice Lin', address: 'alice@client-studio.io' },
        to: [{ name: ctx.displayName, address: ctx.address }],
        cc: [{ name: 'Design Ops', address: 'ops@client-studio.io' }],
        replyTo: null,
        deliveredTo: ctx.address,
        messageIdHeader: `<msg-01-${ctx.mailboxId}@client-studio.io>`,
        inReplyTo: null,
        subject: `Q4 品牌官网改版视觉稿确认（${ctx.domainName}）`,
        preview: '你好，最新 Monochrome Noir 极简黑白灰大圆角视觉稿与多域名规范已整理完毕，请查阅附件确认。',
        receivedAt: new Date(now - 18 * 60_000).toISOString(),
        isUnread: true,
        isStarred: true,
        hasAttachment: true,
        messageCount: 2,
        labels: ['design'],
        authVerification: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
        rawHtml: `<p>你好 ${ctx.displayName}，</p>
<p>最新 <strong>Monochrome Noir</strong> 极简黑白灰大圆角视觉稿已上传，包含三栏统一收件箱与多域名徽章规范。</p>
<p>请确认以下追踪像素与外链图片默认被安全拦截：</p>
<img src="https://tracker.client-studio.io/open.gif?id=1024" alt="品牌横幅预览" width="240" />
<p>如有修改建议请直接点击「回复」，系统会自动匹配 <code>${ctx.address}</code> 作为发件身份。</p>
<blockquote>注：此邮件来自 Mock JMAP 联调环境，便于无实机 Stalwart 时完整测试安全读信与外链拦截。</blockquote>`,
        plainText: `你好 ${ctx.displayName}，最新 Monochrome Noir 极简黑白灰大圆角视觉稿已上传，请查阅附件确认。`,
        attachments: [
          {
            blobId: blobPdfId,
            filename: `${ctx.domainName}-design-brief.txt`,
            mimeType: 'text/plain; charset=utf-8',
            sizeBytes: 128,
          },
        ],
      },
      {
        jmapEmailId: `M-${ctx.mailboxId.slice(0, 4)}-00`,
        threadId: `T-${ctx.mailboxId.slice(0, 4)}-01`,
        folder: 'inbox',
        from: { name: ctx.displayName, address: ctx.address },
        to: [{ name: 'Alice Lin', address: 'alice@client-studio.io' }],
        cc: [],
        replyTo: null,
        deliveredTo: ctx.address,
        messageIdHeader: `<msg-00-${ctx.mailboxId}@${ctx.domainName}>`,
        inReplyTo: null,
        subject: `Q4 品牌官网改版视觉稿确认（${ctx.domainName}）`,
        preview: 'Alice 你好，请把最新一版三栏收件箱与黑白灰圆角规范发我评审，感谢！',
        receivedAt: new Date(now - 3 * 3600_000).toISOString(),
        isUnread: false,
        isStarred: false,
        hasAttachment: false,
        messageCount: 2,
        labels: ['design'],
        authVerification: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
        rawHtml: '<p>Alice 你好，请把最新一版三栏收件箱与黑白灰圆角规范发我评审，感谢！</p>',
        plainText: 'Alice 你好，请把最新一版三栏收件箱与黑白灰圆角规范发我评审，感谢！',
        attachments: [],
      },
      {
        jmapEmailId: `M-${ctx.mailboxId.slice(0, 4)}-02`,
        threadId: `T-${ctx.mailboxId.slice(0, 4)}-02`,
        folder: 'inbox',
        from: { name: 'Billing Bot', address: 'billing@cloud-vendor.example' },
        to: [{ address: aliasTarget }],
        cc: [],
        replyTo: { name: 'Support', address: 'support@cloud-vendor.example' },
        deliveredTo: aliasTarget,
        messageIdHeader: `<msg-02-${ctx.mailboxId}@cloud-vendor.example>`,
        inReplyTo: null,
        subject: `账单通知与安全附件校验示例 (#2026-12)`,
        preview: '本月基础设施结算账单已生成，邮件附带一个 .js 示例文件用于演示高风险附件下载二次确认。',
        receivedAt: new Date(now - 2 * 3600_000).toISOString(),
        isUnread: true,
        isStarred: false,
        hasAttachment: true,
        messageCount: 1,
        labels: ['billing'],
        authVerification: { spf: 'pass', dkim: 'pass', dmarc: 'none' },
        rawHtml: `<p>您好，本月云服务账单已出账（投递至 <strong>${aliasTarget}</strong>）。</p>
<p>查看详情请访问 <a href="https://status.cloud-vendor.example/billing">账单门户</a>。</p>
<div style="background-image:url(https://pixel.cloud-vendor.example/bg.png);padding:8px;border:1px solid #ddd;border-radius:8px;">含外链 CSS 背景图测试块</div>`,
        plainText: `您好，本月云服务账单已出账（投递至 ${aliasTarget}）。`,
        attachments: [
          {
            blobId: blobDangerId,
            filename: 'invoice-helper.js',
            mimeType: 'application/javascript',
            sizeBytes: 64,
          },
        ],
      },
      {
        jmapEmailId: `M-${ctx.mailboxId.slice(0, 4)}-03`,
        threadId: `T-${ctx.mailboxId.slice(0, 4)}-03`,
        folder: 'sent',
        from: { name: ctx.displayName, address: ctx.address },
        to: [{ name: 'Partner Team', address: 'team@partner.example' }],
        cc: [],
        replyTo: null,
        deliveredTo: ctx.address,
        messageIdHeader: `<msg-03-${ctx.mailboxId}@${ctx.domainName}>`,
        inReplyTo: null,
        subject: `已发送：${ctx.domainName} 域名接入完成通知`,
        preview: 'MX / SPF / DKIM / DMARC 已全部通过绿灯巡检，现已开放正式邮件收发。',
        receivedAt: new Date(now - 24 * 3600_000).toISOString(),
        isUnread: false,
        isStarred: false,
        hasAttachment: false,
        messageCount: 1,
        labels: [],
        authVerification: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
        rawHtml: `<p>Hi Team，</p><p><strong>${ctx.domainName}</strong> 域名 DNS 绿灯巡检已全部通过，欢迎随时联系。</p>`,
        plainText: `Hi Team，${ctx.domainName} 域名 DNS 绿灯巡检已全部通过，欢迎随时联系。`,
        attachments: [],
      },
    );

    return list;
  }

  private toMailListItem(
    ctx: AuthorizedMailboxContext,
    msg: JmapMailboxMessage,
    allMessages: JmapMailboxMessage[],
  ): MailListItem {
    const threadCount = allMessages.filter((m) => m.threadId === msg.threadId).length;
    return {
      id: buildCompositeMailId(ctx.mailboxId, msg.jmapEmailId),
      threadId: buildCompositeMailId(ctx.mailboxId, msg.threadId),
      mailboxId: ctx.mailboxId,
      mailboxAddress: ctx.address,
      domainId: ctx.domainId,
      domainName: ctx.domainName,
      domainBadgeColor: ctx.domainBadgeColor,
      from: msg.from,
      to: msg.to,
      subject: msg.subject,
      preview: msg.preview.slice(0, 160),
      receivedAt: msg.receivedAt,
      isUnread: msg.isUnread,
      isStarred: msg.isStarred,
      hasAttachment: msg.hasAttachment,
      messageCount: Math.max(1, threadCount),
      labels: msg.labels,
      folder: msg.folder,
    };
  }

  async getFolderCounts(ctx: AuthorizedMailboxContext): Promise<MailFolderCounts> {
    const list = this.ensureMailboxList(ctx);
    return {
      inbox: list.filter((m) => m.folder === 'inbox').length,
      unread: list.filter((m) => m.folder === 'inbox' && m.isUnread).length,
      starred: list.filter((m) => m.isStarred && m.folder !== 'trash').length,
      sent: list.filter((m) => m.folder === 'sent').length,
      drafts: list.filter((m) => m.folder === 'drafts').length,
      archive: list.filter((m) => m.folder === 'archive').length,
      spam: list.filter((m) => m.folder === 'spam').length,
      trash: list.filter((m) => m.folder === 'trash').length,
    };
  }

  async listMessages(
    ctx: AuthorizedMailboxContext,
    input: JmapQueryMessagesInput,
  ): Promise<{ items: MailListItem[]; total: number }> {
    const all = this.ensureMailboxList(ctx);
    const parsed = input.q?.trim() ? parseSearchQueryText(input.q) : null;

    const filtered = all.filter((m) => {
      // Starred filter can span non-trash folders when requested from inbox view
      if (input.starredOnly) {
        if (!m.isStarred || m.folder === 'trash') return false;
      } else if (m.folder !== input.folder) {
        return false;
      }

      if (input.unreadOnly || parsed?.unreadOnly) {
        if (!m.isUnread) return false;
      }
      if (input.hasAttachment || parsed?.hasAttachment) {
        if (!m.hasAttachment) return false;
      }
      if (parsed?.domain && ctx.domainName.toLowerCase() !== parsed.domain) {
        return false;
      }
      if (parsed?.from) {
        const hay = `${m.from.name ?? ''} ${m.from.address}`.toLowerCase();
        if (!hay.includes(parsed.from)) return false;
      }
      if (parsed?.after) {
        if (Date.parse(m.receivedAt) < Date.parse(parsed.after)) return false;
      }
      if (parsed?.freeText) {
        const needle = parsed.freeText.toLowerCase();
        const hay = [
          m.subject,
          m.preview,
          m.plainText,
          m.from.name ?? '',
          m.from.address,
          ...m.to.map((t) => `${t.name ?? ''} ${t.address}`),
          ctx.domainName,
          ctx.address,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
    const offset = input.offset ?? 0;
    const paged = filtered.slice(offset, offset + input.limit);

    return {
      items: paged.map((m) => this.toMailListItem(ctx, m, all)),
      total: filtered.length,
    };
  }

  async getMessageDetail(
    ctx: AuthorizedMailboxContext,
    jmapEmailId: string,
    options: { allowRemoteImages: boolean; senderTrustedForImages: boolean },
  ): Promise<MailDetail> {
    const all = this.ensureMailboxList(ctx);
    const msg = all.find((m) => m.jmapEmailId === jmapEmailId);
    if (!msg) {
      throw new AppError(404, 'NOT_FOUND', '未找到指定的邮件');
    }

    const threadSiblings: MailThreadMessageSummary[] = all
      .filter((m) => m.threadId === msg.threadId)
      .sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt))
      .map((m) => ({
        id: buildCompositeMailId(ctx.mailboxId, m.jmapEmailId),
        from: m.from,
        to: m.to,
        cc: m.cc,
        subject: m.subject,
        preview: m.preview,
        receivedAt: m.receivedAt,
        isUnread: m.isUnread,
        hasAttachment: m.hasAttachment,
      }));

    const allowImages = options.allowRemoteImages || options.senderTrustedForImages;
    const sanitized = msg.rawHtml.trim()
      ? sanitizeEmailHtmlServer(msg.rawHtml, { allowRemoteImages: allowImages })
      : {
          html: plainTextToSafeHtml(msg.plainText),
          blockedRemoteImageCount: 0,
          totalRemoteImageCount: 0,
        };

    const base = this.toMailListItem(ctx, msg, all);
    return {
      ...base,
      cc: msg.cc,
      replyTo: msg.replyTo ?? null,
      deliveredTo: msg.deliveredTo || ctx.address,
      messageIdHeader: msg.messageIdHeader,
      inReplyTo: msg.inReplyTo ?? null,
      authVerification: msg.authVerification,
      sanitizedHtml: sanitized.html,
      plainText: msg.plainText,
      blockedRemoteImageCount: sanitized.blockedRemoteImageCount,
      senderTrustedForImages: options.senderTrustedForImages,
      attachments: msg.attachments.map((att) =>
        formatAttachmentItem(ctx.mailboxId, att, isDangerousAttachmentFilename(att.filename)),
      ),
      threadMessages: threadSiblings,
    };
  }

  async batchUpdate(
    ctx: AuthorizedMailboxContext,
    jmapEmailIds: string[],
    action: BatchMailAction,
    targetFolder?: SystemFolder,
  ): Promise<{ updatedIds: string[]; deletedIds: string[] }> {
    const list = this.ensureMailboxList(ctx);
    const idSet = new Set(jmapEmailIds);
    const updatedIds: string[] = [];
    const deletedIds: string[] = [];

    if (action === 'delete_forever') {
      const remaining = list.filter((m) => {
        if (idSet.has(m.jmapEmailId)) {
          deletedIds.push(m.jmapEmailId);
          return false;
        }
        return true;
      });
      this.mailboxMessages.set(ctx.mailboxId, remaining);
      for (const did of deletedIds) {
        this.events.emit(`mailbox:${ctx.mailboxId}`, {
          event: 'email.updated',
          data: {
            id: buildCompositeMailId(ctx.mailboxId, did),
            mailboxId: ctx.mailboxId,
            deleted: true,
          },
        } satisfies Exclude<MailSseEvent, { event: 'hello' | 'heartbeat' }>);
      }
      return { updatedIds, deletedIds };
    }

    for (const m of list) {
      if (!idSet.has(m.jmapEmailId)) continue;
      if (action === 'mark_read') m.isUnread = false;
      else if (action === 'mark_unread') m.isUnread = true;
      else if (action === 'star') m.isStarred = true;
      else if (action === 'unstar') m.isStarred = false;
      else if (action === 'archive') m.folder = 'archive';
      else if (action === 'trash') m.folder = 'trash';
      else if (action === 'spam') m.folder = 'spam';
      else if (action === 'move' && targetFolder) m.folder = targetFolder;

      updatedIds.push(m.jmapEmailId);
      this.events.emit(`mailbox:${ctx.mailboxId}`, {
        event: 'email.updated',
        data: {
          id: buildCompositeMailId(ctx.mailboxId, m.jmapEmailId),
          mailboxId: ctx.mailboxId,
          isUnread: m.isUnread,
          isStarred: m.isStarred,
          folder: m.folder,
        },
      } satisfies Exclude<MailSseEvent, { event: 'hello' | 'heartbeat' }>);
    }

    return { updatedIds, deletedIds };
  }

  async saveDraft(
    ctx: AuthorizedMailboxContext,
    input: JmapSaveDraftInput,
  ): Promise<{ draftId: string; savedAt: string }> {
    const list = this.ensureMailboxList(ctx);
    const nowIso = new Date().toISOString();
    const draftId = input.draftId || `D-${++this.seq}`;
    const existingIdx = list.findIndex((m) => m.jmapEmailId === draftId);

    const record: JmapMailboxMessage = {
      jmapEmailId: draftId,
      threadId: `T-${draftId}`,
      folder: 'drafts',
      from: { name: input.fromName || ctx.displayName, address: input.fromAddress },
      to: input.to.map((address) => ({ address })),
      cc: input.cc.map((address) => ({ address })),
      replyTo: null,
      deliveredTo: input.fromAddress,
      subject: input.subject || '（无主题草稿）',
      preview: input.textBody.slice(0, 160),
      receivedAt: nowIso,
      isUnread: false,
      isStarred: false,
      hasAttachment: Boolean(input.attachments && input.attachments.length > 0),
      messageCount: 1,
      labels: [],
      authVerification: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
      rawHtml: input.htmlBody,
      plainText: input.textBody,
      attachments: input.attachments ?? [],
      inReplyTo: input.inReplyToMessageId ?? null,
    };

    if (existingIdx >= 0) {
      list[existingIdx] = record;
    } else {
      list.unshift(record);
    }

    return { draftId, savedAt: nowIso };
  }

  async sendEmail(
    ctx: AuthorizedMailboxContext,
    input: JmapSendEmailInput,
  ): Promise<{ emailId: string; submissionId: string; sentAt: string }> {
    const list = this.ensureMailboxList(ctx);
    if (input.draftId) {
      const idx = list.findIndex((m) => m.jmapEmailId === input.draftId && m.folder === 'drafts');
      if (idx >= 0) list.splice(idx, 1);
    }

    const emailId = `S-${++this.seq}`;
    const submissionId = `SUB-${this.seq}`;
    const sentAt = new Date().toISOString();

    const sentMsg: JmapMailboxMessage = {
      jmapEmailId: emailId,
      threadId: input.inReplyToMessageId ? `T-reply-${this.seq}` : `T-${emailId}`,
      folder: 'sent',
      from: { name: input.fromName || ctx.displayName, address: input.fromAddress },
      to: input.to.map((address) => ({ address })),
      cc: input.cc.map((address) => ({ address })),
      replyTo: null,
      deliveredTo: input.fromAddress,
      messageIdHeader: `<${emailId}@${ctx.domainName}>`,
      inReplyTo: input.inReplyToMessageId ?? null,
      subject: input.subject || '（无主题）',
      preview: input.textBody.slice(0, 160),
      receivedAt: sentAt,
      isUnread: false,
      isStarred: false,
      hasAttachment: Boolean(input.attachments && input.attachments.length > 0),
      messageCount: 1,
      labels: [],
      authVerification: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
      rawHtml: input.htmlBody,
      plainText: input.textBody,
      attachments: input.attachments ?? [],
    };

    list.unshift(sentMsg);

    const listItem = this.toMailListItem(ctx, sentMsg, list);
    this.events.emit(`mailbox:${ctx.mailboxId}`, {
      event: 'email.created',
      data: {
        message: listItem,
        unreadDelta: 0,
        mailboxId: ctx.mailboxId,
        domainId: ctx.domainId,
      },
    } satisfies Exclude<MailSseEvent, { event: 'hello' | 'heartbeat' }>);

    return { emailId, submissionId, sentAt };
  }

  async uploadBlob(
    ctx: AuthorizedMailboxContext,
    data: Uint8Array,
    filename: string,
    mimeType: string,
  ): Promise<JmapUploadBlobResult> {
    const blobId = `blob_${++this.seq}`;
    this.seedBlob({
      blobId,
      mailboxId: ctx.mailboxId,
      filename: sanitizeAttachmentFilename(filename),
      mimeType,
      data,
    });
    return {
      blobId,
      mimeType,
      sizeBytes: data.byteLength,
    };
  }

  async downloadBlob(
    ctx: AuthorizedMailboxContext,
    blobId: string,
    fallbackFilename = 'attachment.bin',
    fallbackMimeType = 'application/octet-stream',
  ): Promise<JmapDownloadBlobResult> {
    const stored = this.blobs.get(`${ctx.mailboxId}:${blobId}`);
    if (!stored) {
      throw new AppError(404, 'NOT_FOUND', '未找到指定的附件');
    }

    const bytes = stored.data;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });

    return {
      stream,
      mimeType: stored.mimeType || fallbackMimeType,
      filename: stored.filename || sanitizeAttachmentFilename(fallbackFilename),
      sizeBytes: bytes.byteLength,
    };
  }

  async subscribe(
    contexts: AuthorizedMailboxContext[],
    signal: AbortSignal,
    onEvent: (event: Exclude<MailSseEvent, { event: 'hello' | 'heartbeat' }>) => void,
  ): Promise<() => void> {
    const listeners: Array<{ channel: string; fn: (ev: Exclude<MailSseEvent, { event: 'hello' | 'heartbeat' }>) => void }> = [];

    for (const ctx of contexts) {
      const channel = `mailbox:${ctx.mailboxId}`;
      const fn = (ev: Exclude<MailSseEvent, { event: 'hello' | 'heartbeat' }>) => {
        if (!signal.aborted) onEvent(ev);
      };
      this.events.on(channel, fn);
      listeners.push({ channel, fn });
    }

    const cleanup = () => {
      for (const l of listeners) {
        this.events.off(l.channel, l.fn);
      }
    };
    signal.addEventListener('abort', cleanup, { once: true });
    return cleanup;
  }
}

declare global {
  var __spaceyMockJmapProvider: MockJmapProvider | undefined;
}

export function getSingletonMockJmapProvider(): MockJmapProvider {
  if (!globalThis.__spaceyMockJmapProvider) {
    globalThis.__spaceyMockJmapProvider = new MockJmapProvider();
  }
  return globalThis.__spaceyMockJmapProvider;
}
