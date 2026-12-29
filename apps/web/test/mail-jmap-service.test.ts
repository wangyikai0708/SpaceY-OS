import type { QueryResult, QueryResultRow } from 'pg';
import { describe, expect, it } from 'vitest';
import type { MailSseEvent, MailboxStatus } from '@/lib/contracts';
import type { DbRunner } from '@/lib/server/db';
import {
  MockJmapProvider,
  StalwartJmapClient,
  parseAuthenticationResults,
  parseSearchQueryText,
  type AuthorizedMailboxContext,
} from '@/lib/server/jmap';
import {
  addTrustedImageSender,
  batchUpdateMessages,
  downloadMailAttachment,
  getMailMessageDetail,
  listMailMessages,
  saveMailDraft,
  sendMailMessage,
  uploadMailAttachment,
} from '@/lib/server/services/mail-service';

function asResult<T extends QueryResultRow>(rows: T[]): QueryResult<T> {
  return {
    rows,
    command: 'SELECT',
    rowCount: rows.length,
    oid: 0,
    fields: [],
  };
}

describe('Stalwart JMAP HTTP Client & Protocol Helpers', () => {
  it('parses Authentication-Results header into SPF/DKIM/DMARC summary', () => {
    expect(
      parseAuthenticationResults(
        'mx.spacey.io; spf=pass smtp.mailfrom=client.io; dkim=pass header.d=client.io; dmarc=pass',
      ),
    ).toEqual({ spf: 'pass', dkim: 'pass', dmarc: 'pass' });

    expect(
      parseAuthenticationResults('spf=softfail; dkim=fail; dmarc=none'),
    ).toEqual({ spf: 'fail', dkim: 'fail', dmarc: 'none' });
  });

  it('parses structured search query syntax', () => {
    const parsed = parseSearchQueryText(
      'domain:brandA.com from:alice has:attachment is:unread after:2026-12-01 visual spec',
    );
    expect(parsed.domain).toBe('branda.com');
    expect(parsed.from).toBe('alice');
    expect(parsed.hasAttachment).toBe(true);
    expect(parsed.unreadOnly).toBe(true);
    expect(parsed.after).toContain('2026-12-01');
    expect(parsed.freeText).toBe('visual spec');
  });

  it('discovers /.well-known/jmap session and executes Email/query + Email/get with master user auth', async () => {
    const seenHeaders: string[] = [];
    const seenUrls: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      seenHeaders.push(auth);

      if (url.endsWith('/.well-known/jmap')) {
        return new Response(
          JSON.stringify({
            username: 'hi@branda.com',
            apiUrl: '/jmap',
            uploadUrl: '/jmap/upload/{accountId}/',
            downloadUrl: '/jmap/download/{accountId}/{blobId}/{name}?type={type}',
            eventSourceUrl: '/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acc_1' },
            capabilities: {},
          }),
          { status: 200 },
        );
      }

      const body = JSON.parse(String(init?.body ?? '{}')) as {
        methodCalls: Array<[string, Record<string, unknown>, string]>;
      };
      const firstMethod = body.methodCalls[0]?.[0];

      if (firstMethod === 'Mailbox/get') {
        return new Response(
          JSON.stringify({
            methodResponses: [
              [
                'Mailbox/get',
                {
                  list: [
                    { id: 'mb_inbox', name: 'Inbox', role: 'inbox', totalEmails: 1, unreadEmails: 1 },
                    { id: 'mb_sent', name: 'Sent', role: 'sent', totalEmails: 0, unreadEmails: 0 },
                  ],
                },
                'm0',
              ],
            ],
          }),
          { status: 200 },
        );
      }

      if (firstMethod === 'Email/query') {
        return new Response(
          JSON.stringify({
            methodResponses: [
              ['Email/query', { ids: ['E101'], total: 1 }, 'q0'],
              [
                'Email/get',
                {
                  list: [
                    {
                      id: 'E101',
                      threadId: 'TH1',
                      mailboxIds: { mb_inbox: true },
                      keywords: {},
                      from: [{ name: 'Alice', email: 'alice@partner.io' }],
                      to: [{ email: 'hi@branda.com' }],
                      subject: 'Live JMAP Hello',
                      preview: 'Testing live JMAP client',
                      receivedAt: '2026-12-25T05:00:00Z',
                      hasAttachment: false,
                    },
                  ],
                },
                'g0',
              ],
            ],
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ methodResponses: [] }), { status: 200 });
    };

    const client = new StalwartJmapClient({
      baseUrl: 'http://stalwart:8080',
      authMode: 'master_user',
      masterUser: 'admin',
      masterPassword: 'secret-master-password',
      adminUser: 'admin',
      adminPassword: 'secret-master-password',
      fetchFn: mockFetch,
    });

    const ctx: AuthorizedMailboxContext = {
      mailboxId: 'mbx-1',
      address: 'hi@branda.com',
      localPart: 'hi',
      displayName: 'Brand A',
      aliases: ['hello@branda.com'],
      status: 'active',
      canSend: true,
      domainId: 'dom-a',
      domainName: 'branda.com',
      domainBrandName: 'Brand A',
      domainBadgeColor: 'violet',
      sendingEnabled: true,
      dnsHealth: 'green',
      defaultSignatureHtml: '<p>Brand A</p>',
      stalwartPrincipalName: 'hi@branda.com',
    };

    const res = await client.listMessages(ctx, { folder: 'inbox', limit: 20 });
    expect(res.total).toBe(1);
    expect(res.items[0]?.id).toBe('mbx-1:E101');
    expect(res.items[0]?.isUnread).toBe(true);
    expect(seenUrls[0]).toBe('http://stalwart:8080/.well-known/jmap');
    expect(seenHeaders[0]).toBe(
      `Basic ${Buffer.from('hi@branda.com*admin:secret-master-password').toString('base64')}`,
    );
  });

  it('resolves target mailbox accountId via Principal/get and rebases session URLs in admin_basic mode', async () => {
    const seenUrls: string[] = [];
    const seenAccountIds: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);

      if (url.endsWith('/.well-known/jmap')) {
        return new Response(
          JSON.stringify({
            username: 'Fallback Administrator',
            apiUrl: 'http://mail.skotor.com:8080/jmap/',
            uploadUrl: 'http://mail.skotor.com:8080/jmap/upload/{accountId}/',
            downloadUrl: 'http://mail.skotor.com:8080/jmap/download/{accountId}/{blobId}/{name}?accept={type}',
            eventSourceUrl: 'http://mail.skotor.com:8080/jmap/eventsource/?types={types}&closeafter={closeafter}&ping={ping}',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'd333333' },
            capabilities: {},
          }),
          { status: 200 },
        );
      }

      const body = JSON.parse(String(init?.body ?? '{}')) as {
        methodCalls: Array<[string, Record<string, unknown>, string]>;
      };
      const firstMethod = body.methodCalls[0]?.[0];
      const firstArgs = body.methodCalls[0]?.[1] ?? {};
      seenAccountIds.push(String(firstArgs.accountId ?? ''));

      if (firstMethod === 'Principal/get') {
        return new Response(
          JSON.stringify({
            methodResponses: [
              [
                'Principal/get',
                {
                  list: [
                    { id: 'f', name: 'roki@skotor.com', email: 'roki@skotor.com' },
                  ],
                },
                'p0',
              ],
            ],
          }),
          { status: 200 },
        );
      }

      if (firstMethod === 'Mailbox/get') {
        return new Response(
          JSON.stringify({
            methodResponses: [
              [
                'Mailbox/get',
                {
                  list: [
                    { id: 'a', name: 'Inbox', role: 'inbox', totalEmails: 5, unreadEmails: 2 },
                  ],
                },
                'm0',
              ],
            ],
          }),
          { status: 200 },
        );
      }

      if (firstMethod === 'Email/query') {
        return new Response(
          JSON.stringify({
            methodResponses: [
              ['Email/query', { ids: ['E1'], total: 1 }, 'q0'],
              [
                'Email/get',
                {
                  list: [
                    {
                      id: 'E1',
                      threadId: 'T1',
                      mailboxIds: { a: true },
                      keywords: {},
                      from: [{ name: 'Shopify', email: 'email@shopify.com' }],
                      to: [{ email: 'yikai@skotor.com' }],
                      subject: 'Order',
                      preview: 'Hello',
                      receivedAt: '2026-12-25T06:42:05Z',
                      hasAttachment: false,
                    },
                  ],
                },
                'g0',
              ],
            ],
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ methodResponses: [] }), { status: 200 });
    };

    const client = new StalwartJmapClient({
      baseUrl: 'http://stalwart:8080',
      authMode: 'admin_basic',
      masterUser: 'admin',
      masterPassword: 'admin-password',
      adminUser: 'admin',
      adminPassword: 'admin-password',
      fetchFn: mockFetch,
    });

    const ctx: AuthorizedMailboxContext = {
      mailboxId: 'mbx-roki',
      address: 'roki@skotor.com',
      localPart: 'roki',
      displayName: 'Roki',
      aliases: ['yikai@skotor.com'],
      status: 'active',
      canSend: true,
      domainId: 'dom-skotor',
      domainName: 'skotor.com',
      domainBrandName: 'Skotor',
      domainBadgeColor: 'violet',
      sendingEnabled: true,
      dnsHealth: 'yellow',
      defaultSignatureHtml: '',
      stalwartPrincipalName: 'roki@skotor.com',
    };

    const res = await client.listMessages(ctx, { folder: 'inbox', limit: 10 });
    expect(res.total).toBe(1);
    expect(res.items[0]?.id).toBe('mbx-roki:E1');
    // All requests must stay rebased on internal Docker baseUrl, never leaking mail.skotor.com:8080
    expect(seenUrls.every((u) => u.startsWith('http://stalwart:8080/'))).toBe(true);
    // Principal/get uses fallback-admin accountId, then Mailbox/get & Email/query use resolved 'f'
    expect(seenAccountIds).toEqual(['d333333', 'f', 'f']);
  });
});

describe('BFF Mail Service: Multi-account Aggregation, Authorization, Send Guard & SSE', () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const otherMailboxId = '99999999-9999-4999-8999-999999999999';

  interface BindingRow {
    mailbox_id: string;
    address: string;
    local_part: string;
    display_name: string;
    aliases: string[];
    status: MailboxStatus;
    can_send: boolean;
    domain_id: string;
    domain_name: string;
    domain_brand_name: string;
    badge_color: string;
    sending_enabled: boolean;
    dns_health: 'red' | 'yellow' | 'green';
    default_signature_html: string;
    domain_signature_html: string;
    stalwart_principal_name: string;
  }

  function createServiceHarness() {
    const trustedSenders = new Set<string>();
    const auditActions: string[] = [];

    const bindings: BindingRow[] = [
      {
        mailbox_id: 'mbx-a',
        address: 'hi@branda.com',
        local_part: 'hi',
        display_name: 'Brand A',
        aliases: ['hello@branda.com'],
        status: 'active',
        can_send: true,
        domain_id: 'dom-a',
        domain_name: 'branda.com',
        domain_brand_name: 'Brand A',
        badge_color: 'violet',
        sending_enabled: true,
        dns_health: 'green',
        default_signature_html: '<p>Brand A Signature</p>',
        domain_signature_html: '',
        stalwart_principal_name: 'hi@branda.com',
      },
      {
        mailbox_id: 'mbx-b',
        address: 'support@brandb.com',
        local_part: 'support',
        display_name: 'Brand B',
        aliases: [],
        status: 'active',
        can_send: true,
        domain_id: 'dom-b',
        domain_name: 'brandb.com',
        domain_brand_name: 'Brand B',
        badge_color: 'sky',
        sending_enabled: false, // DNS red lock!
        dns_health: 'red',
        default_signature_html: '<p>Brand B Signature</p>',
        domain_signature_html: '',
        stalwart_principal_name: 'support@brandb.com',
      },
      {
        mailbox_id: 'mbx-yellow-off',
        address: 'ops@brandc.com',
        local_part: 'ops',
        display_name: 'Brand C Ops',
        aliases: [],
        status: 'active',
        can_send: true,
        domain_id: 'dom-c',
        domain_name: 'brandc.com',
        domain_brand_name: 'Brand C',
        badge_color: 'amber',
        sending_enabled: false, // DNS yellow, manually switched off
        dns_health: 'yellow',
        default_signature_html: '',
        domain_signature_html: '',
        stalwart_principal_name: 'ops@brandc.com',
      },
      {
        mailbox_id: 'mbx-arch',
        address: 'old@branda.com',
        local_part: 'old',
        display_name: 'Archived Box',
        aliases: [],
        status: 'suspended_archive',
        can_send: false,
        domain_id: 'dom-a',
        domain_name: 'branda.com',
        domain_brand_name: 'Brand A',
        badge_color: 'violet',
        sending_enabled: true,
        dns_health: 'green',
        default_signature_html: '',
        domain_signature_html: '',
        stalwart_principal_name: 'old@branda.com',
      },
    ];

    const db: DbRunner = {
      async query<T extends QueryResultRow>(text: string, params: unknown[] = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        if (sql.includes('FROM mailbox_bindings b')) {
          return asResult((params[0] === userId ? bindings : []) as unknown as T[]);
        }
        if (sql.startsWith('SELECT sender_address FROM trusted_image_senders')) {
          return asResult(
            Array.from(trustedSenders).map((s) => ({ sender_address: s })) as unknown as T[],
          );
        }
        if (sql.startsWith('INSERT INTO trusted_image_senders')) {
          trustedSenders.add(String(params[1]).toLowerCase());
          return asResult([] as unknown as T[]);
        }
        if (sql.startsWith('INSERT INTO audit_logs')) {
          auditActions.push(String(params[2]));
          return asResult([] as unknown as T[]);
        }
        return asResult([] as unknown as T[]);
      },
    };

    const provider = new MockJmapProvider();
    return { db, provider, trustedSenders, auditActions };
  }

  it('aggregates multiple domains in Unified Inbox sorted by receivedAt DESC and supports domain/mailbox scopes', async () => {
    const h = createServiceHarness();

    const unified = await listMailMessages(userId, { scope: 'unified', folder: 'inbox' }, h);
    expect(unified.data.mode).toBe('mock');
    expect(unified.data.items.length).toBeGreaterThanOrEqual(6);

    // Verify descending timestamp order across all domains
    for (let i = 1; i < unified.data.items.length; i++) {
      const prev = Date.parse(unified.data.items[i - 1]!.receivedAt);
      const curr = Date.parse(unified.data.items[i]!.receivedAt);
      expect(prev).toBeGreaterThanOrEqual(curr);
    }

    // Domain scope returns only brandb.com messages
    const domainScoped = await listMailMessages(
      userId,
      { scope: 'domain:dom-b', folder: 'inbox' },
      h,
    );
    expect(domainScoped.data.items.length).toBeGreaterThan(0);
    expect(domainScoped.data.items.every((m) => m.domainName === 'brandb.com')).toBe(true);

    // Unauthorized mailbox or domain scope is rejected with 403
    await expect(
      listMailMessages(userId, { scope: `mailbox:${otherMailboxId}`, folder: 'inbox' }, h),
    ).rejects.toThrow('您无权访问该邮箱账号');
  });

  it('blocks privilege escalation on From identity, enforces DNS sending lock, and allows authorized aliases', async () => {
    const h = createServiceHarness();
    const actor = { email: 'owner@branda.com', ipAddress: '10.8.0.2' };

    // 1. Unauthorized mailboxId -> 403 FORBIDDEN
    await expect(
      sendMailMessage(
        userId,
        actor,
        {
          fromMailboxId: otherMailboxId,
          to: ['client@example.com'],
          cc: [],
          bcc: [],
          subject: 'Spoofed mailbox',
          htmlBody: '<p>hi</p>',
          textBody: 'hi',
        },
        h,
      ),
    ).rejects.toThrow('无权使用该发件邮箱');

    // 2. Spoofed From address not in primary/aliases -> 403 FORBIDDEN
    await expect(
      sendMailMessage(
        userId,
        actor,
        {
          fromMailboxId: 'mbx-a',
          fromAddress: 'ceo@branda.com',
          to: ['client@example.com'],
          cc: [],
          bcc: [],
          subject: 'Spoofed alias',
          htmlBody: '<p>hi</p>',
          textBody: 'hi',
        },
        h,
      ),
    ).rejects.toThrow('已拦截越权发信');

    // 3. Domain with sendingEnabled=false (DNS red) -> 403 DOMAIN_DNS_NOT_READY (DNS required items)
    await expect(
      sendMailMessage(
        userId,
        actor,
        {
          fromMailboxId: 'mbx-b',
          fromAddress: 'support@brandb.com',
          to: ['client@example.com'],
          cc: [],
          bcc: [],
          subject: 'DNS red test',
          htmlBody: '<p>hi</p>',
          textBody: 'hi',
        },
        h,
      ),
    ).rejects.toThrow('尚未通过 DNS 必需项');

    // 3b. Domain with dnsHealth=yellow and sendingEnabled=false -> distinguishes switch-off from DNS red
    await expect(
      sendMailMessage(
        userId,
        actor,
        {
          fromMailboxId: 'mbx-yellow-off',
          fromAddress: 'ops@brandc.com',
          to: ['client@example.com'],
          cc: [],
          bcc: [],
          subject: 'Yellow switch-off test',
          htmlBody: '<p>hi</p>',
          textBody: 'hi',
        },
        h,
      ),
    ).rejects.toThrow('发信开关当前处于关闭状态');

    // 4. Read-only archived mailbox -> 403 FORBIDDEN
    await expect(
      sendMailMessage(
        userId,
        actor,
        {
          fromMailboxId: 'mbx-arch',
          to: ['client@example.com'],
          cc: [],
          bcc: [],
          subject: 'Archived box send',
          htmlBody: '<p>hi</p>',
          textBody: 'hi',
        },
        h,
      ),
    ).rejects.toThrow('只读归档');

    // 5. Authorized alias on green domain succeeds & records audit log
    const draft = await saveMailDraft(
      userId,
      {
        fromMailboxId: 'mbx-a',
        fromAddress: 'hello@branda.com',
        to: ['client@example.com'],
        cc: [],
        bcc: [],
        subject: 'Alias send test',
        htmlBody: '<p>Hello from alias</p>',
        textBody: 'Hello from alias',
      },
      h,
    );
    expect(draft.draftId).toBeTruthy();

    const sent = await sendMailMessage(
      userId,
      actor,
      {
        draftId: draft.draftId,
        fromMailboxId: 'mbx-a',
        fromAddress: 'hello@branda.com',
        to: ['client@example.com'],
        cc: [],
        bcc: [],
        subject: 'Alias send test',
        htmlBody: '<p>Hello from alias</p>',
        textBody: 'Hello from alias',
      },
      h,
    );
    expect(sent.fromAddress).toBe('hello@branda.com');
    expect(h.auditActions).toContain('mail.send');
  });

  it('enforces attachment upload size cap, authorized download proxy, and trusted sender image toggle', async () => {
    const h = createServiceHarness();

    // Exceeding maxAttachmentBytes throws 413 ATTACHMENT_SIZE_EXCEEDED
    await expect(
      uploadMailAttachment(
        userId,
        {
          mailboxId: 'mbx-a',
          filename: 'huge.zip',
          mimeType: 'application/zip',
          data: new Uint8Array(2048),
        },
        { ...h, maxAttachmentBytes: 1024 },
      ),
    ).rejects.toThrow('单封邮件附件总大小不可超过');

    // Authorized upload & download succeeds
    const uploaded = await uploadMailAttachment(
      userId,
      {
        mailboxId: 'mbx-a',
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        data: new TextEncoder().encode('%PDF-1.7 test'),
      },
      h,
    );
    expect(uploaded.isDangerousExt).toBe(false);

    const downloaded = await downloadMailAttachment(
      userId,
      { mailboxId: 'mbx-a', blobId: uploaded.blobId },
      h,
    );
    expect(downloaded.filename).toBe('report.pdf');

    // Downloading attachment from an unauthorized mailbox is blocked
    await expect(
      downloadMailAttachment(
        userId,
        { mailboxId: otherMailboxId, blobId: uploaded.blobId },
        h,
      ),
    ).rejects.toThrow('无权下载该邮箱下的附件');

    // Trusted sender allowlist unlocks remote images automatically on subsequent reads
    const list = await listMailMessages(userId, { scope: 'mailbox:mbx-a', folder: 'inbox' }, h);
    const firstMsg = list.data.items.find((i) => i.from.address === 'alice@client-studio.io')!;
    const beforeTrust = await getMailMessageDetail(userId, firstMsg.id, {}, h);
    expect(beforeTrust.blockedRemoteImageCount).toBeGreaterThan(0);
    expect(beforeTrust.senderTrustedForImages).toBe(false);

    await addTrustedImageSender(userId, 'alice@client-studio.io', h);
    const afterTrust = await getMailMessageDetail(userId, firstMsg.id, {}, h);
    expect(afterTrust.senderTrustedForImages).toBe(true);
    expect(afterTrust.blockedRemoteImageCount).toBe(0);
  });

  it('prevents batch mutations on read-only archived mailboxes and broadcasts SSE events on Mock provider', async () => {
    const h = createServiceHarness();
    const archList = await listMailMessages(
      userId,
      { scope: 'mailbox:mbx-arch', folder: 'inbox' },
      h,
    );
    const archMsg = archList.data.items[0]!;

    await expect(
      batchUpdateMessages(userId, { ids: [archMsg.id], action: 'trash' }, h),
    ).rejects.toThrow('只读归档态');

    // Subscribe to Mock provider SSE events and verify email.created delivery
    const controller = new AbortController();
    const receivedEvents: Array<Exclude<MailSseEvent, { event: 'hello' | 'heartbeat' }>> = [];
    const ctx: AuthorizedMailboxContext = {
      mailboxId: 'mbx-a',
      address: 'hi@branda.com',
      localPart: 'hi',
      displayName: 'Brand A',
      aliases: ['hello@branda.com'],
      status: 'active',
      canSend: true,
      domainId: 'dom-a',
      domainName: 'branda.com',
      domainBrandName: 'Brand A',
      domainBadgeColor: 'violet',
      sendingEnabled: true,
      dnsHealth: 'green',
      defaultSignatureHtml: '',
      stalwartPrincipalName: 'hi@branda.com',
    };

    const unsubscribe = await h.provider.subscribe([ctx], controller.signal, (ev) => {
      receivedEvents.push(ev);
    });

    h.provider.injectIncomingMessage(ctx, {
      jmapEmailId: 'M-SSE-99',
      threadId: 'T-SSE-99',
      folder: 'inbox',
      from: { name: 'Webhook Bot', address: 'bot@github.com' },
      to: [{ address: 'hi@branda.com' }],
      cc: [],
      deliveredTo: 'hi@branda.com',
      subject: 'Real-time SSE Push Verification',
      preview: 'Delivered via SSE',
      receivedAt: new Date().toISOString(),
      isUnread: true,
      isStarred: false,
      hasAttachment: false,
      messageCount: 1,
      labels: [],
      authVerification: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
      rawHtml: '<p>SSE works!</p>',
      plainText: 'SSE works!',
      attachments: [],
    });

    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]?.event).toBe('email.created');
    if (receivedEvents[0]?.event === 'email.created') {
      expect(receivedEvents[0].data.message.subject).toBe('Real-time SSE Push Verification');
      expect(receivedEvents[0].data.unreadDelta).toBe(1);
    }
    unsubscribe();
  });
});
