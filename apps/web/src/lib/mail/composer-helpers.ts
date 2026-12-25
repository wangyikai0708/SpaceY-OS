import type { DnsHealthLevel, MailDetail, MailboxStatus, MailboxSummary } from '@/lib/contracts';

export interface SenderIdentityOption {
  key: string;
  mailboxId: string;
  address: string;
  isAlias: boolean;
  displayName: string;
  domainId: string;
  domainName: string;
  badgeColor: string;
  sendingEnabled: boolean;
  canSend: boolean;
  status: MailboxStatus;
  dnsHealth?: DnsHealthLevel;
  signatureHtml: string;
}

export function buildSenderIdentityOptions(mailboxes: MailboxSummary[]): SenderIdentityOption[] {
  const options: SenderIdentityOption[] = [];
  for (const mbx of mailboxes) {
    const base: SenderIdentityOption = {
      key: `${mbx.id}:${mbx.address.toLowerCase()}`,
      mailboxId: mbx.id,
      address: mbx.address.toLowerCase(),
      isAlias: false,
      displayName: mbx.displayName,
      domainId: mbx.domainId,
      domainName: mbx.domainName,
      badgeColor: mbx.badgeColor,
      sendingEnabled: mbx.sendingEnabled ?? true,
      canSend: (mbx.canSend ?? true) && mbx.status === 'active',
      status: mbx.status,
      dnsHealth: mbx.dnsHealth,
      signatureHtml: mbx.defaultSignatureHtml ?? '',
    };
    options.push(base);

    for (const alias of mbx.aliases ?? []) {
      const normalized = alias.trim().toLowerCase();
      if (!normalized || normalized === base.address) continue;
      options.push({
        ...base,
        key: `${mbx.id}:${normalized}`,
        address: normalized,
        isAlias: true,
      });
    }
  }
  return options;
}

/**
 * Automatically selects the exact recipient identity (primary address or alias)
 * from `deliveredTo` / `to` when replying to an email, preventing cross-domain
 * identity leakage.
 */
export function resolveReplyIdentity(
  mailboxes: MailboxSummary[],
  detail: Pick<MailDetail, 'deliveredTo' | 'to' | 'mailboxId' | 'mailboxAddress'>,
): SenderIdentityOption | null {
  const options = buildSenderIdentityOptions(mailboxes);
  if (options.length === 0) return null;

  const byAddress = new Map(options.map((opt) => [opt.address.toLowerCase(), opt]));

  // 1. Exact Delivered-To header match (handles both primary mailbox & alias)
  const delivered = detail.deliveredTo?.trim().toLowerCase();
  if (delivered && byAddress.has(delivered)) {
    return byAddress.get(delivered)!;
  }

  // 2. Match against any To recipient owned by the user
  for (const recip of detail.to ?? []) {
    const addr = recip.address?.trim().toLowerCase();
    if (addr && byAddress.has(addr)) {
      return byAddress.get(addr)!;
    }
  }

  // 3. Match by owning mailboxId / mailboxAddress
  const byMailbox = options.find((opt) => opt.mailboxId === detail.mailboxId && !opt.isAlias);
  if (byMailbox) return byMailbox;

  const byAddrFallback = detail.mailboxAddress?.trim().toLowerCase();
  if (byAddrFallback && byAddress.has(byAddrFallback)) {
    return byAddress.get(byAddrFallback)!;
  }

  // 4. Fallback to first active sendable identity
  return options.find((opt) => opt.canSend && opt.sendingEnabled) ?? options[0] ?? null;
}

const SIGNATURE_BLOCK_REGEX =
  /<div[^>]*data-spacey-signature="true"[^>]*>[\s\S]*?<\/div>\s*$/i;

/**
 * Replaces or appends a marked signature block without disturbing the user's
 * composed email body.
 */
export function applySignatureToHtml(currentHtml: string, nextSignatureHtml: string): string {
  const stripped = currentHtml.replace(SIGNATURE_BLOCK_REGEX, '').trimEnd();
  const cleanSig = nextSignatureHtml.trim();
  if (!cleanSig) {
    return stripped || '<p></p>';
  }
  const baseBody = stripped || '<p></p>';
  return `${baseBody}<div data-spacey-signature="true"><p>--</p>${cleanSig}</div>`;
}

export function buildReplyDraftContent(
  mode: 'reply' | 'reply_all' | 'forward',
  detail: MailDetail,
  ownedAddresses: string[],
): {
  to: string[];
  cc: string[];
  subject: string;
  quotedHtml: string;
  inReplyToMessageId?: string;
} {
  const ownedSet = new Set(ownedAddresses.map((a) => a.toLowerCase()));
  const replyTarget = (detail.replyTo?.address || detail.from.address).toLowerCase();

  let to: string[] = [];
  let cc: string[] = [];

  if (mode === 'reply') {
    to = [replyTarget];
  } else if (mode === 'reply_all') {
    to = [replyTarget];
    const ccCandidates = [
      ...detail.to.map((x) => x.address.toLowerCase()),
      ...detail.cc.map((x) => x.address.toLowerCase()),
    ].filter((addr) => addr !== replyTarget && !ownedSet.has(addr));
    cc = Array.from(new Set(ccCandidates));
  }

  const rawSubject = detail.subject.trim();
  const subject =
    mode === 'forward'
      ? /^fwd?:/i.test(rawSubject)
        ? rawSubject
        : `Fwd: ${rawSubject}`
      : /^re:/i.test(rawSubject)
        ? rawSubject
        : `Re: ${rawSubject}`;

  const fromLabel = detail.from.name
    ? `${detail.from.name} &lt;${detail.from.address}&gt;`
    : detail.from.address;
  const escapedSnippet = (detail.plainText || detail.preview || '')
    .slice(0, 600)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br/>');

  const headerLine =
    mode === 'forward'
      ? `---------- 转发邮件 ----------<br/>发件人：${fromLabel}<br/>主题：${rawSubject.replace(/</g, '&lt;')}`
      : `在 ${new Date(detail.receivedAt).toLocaleString('zh-CN')}，${fromLabel} 写道：`;

  const quotedHtml = `<p></p><blockquote><p>${headerLine}</p><p>${escapedSnippet}</p></blockquote>`;

  return {
    to,
    cc,
    subject,
    quotedHtml,
    ...(mode !== 'forward' && detail.messageIdHeader
      ? { inReplyToMessageId: detail.messageIdHeader }
      : {}),
  };
}

export function formatRelativeMailTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();

  if (isYesterday) {
    return '昨天';
  }

  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}
