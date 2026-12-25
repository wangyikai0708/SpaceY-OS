import type {
  AuthVerificationSummary,
  BatchMailAction,
  DnsHealthLevel,
  MailAttachmentItem,
  MailDetail,
  MailFolderCounts,
  MailListItem,
  MailSseEvent,
  MailboxStatus,
  SystemFolder,
} from '@/lib/contracts';

export interface AuthorizedMailboxContext {
  mailboxId: string;
  address: string;
  localPart: string;
  displayName: string;
  aliases: string[];
  status: MailboxStatus;
  canSend: boolean;
  domainId: string;
  domainName: string;
  domainBrandName: string;
  domainBadgeColor: string;
  sendingEnabled: boolean;
  dnsHealth: DnsHealthLevel;
  defaultSignatureHtml: string;
  stalwartPrincipalName: string;
}

export interface JmapEmailAddress {
  name?: string | null;
  email: string;
}

export interface JmapSession {
  username: string;
  apiUrl: string;
  downloadUrl: string;
  uploadUrl: string;
  eventSourceUrl: string;
  primaryAccounts: Record<string, string>;
  accounts?: Record<string, { name?: string }>;
  capabilities: Record<string, unknown>;
  state?: string;
}

export interface JmapMailboxRecord {
  id: string;
  name: string;
  role?: string | null;
  totalEmails: number;
  unreadEmails: number;
}

export interface JmapQueryMessagesInput {
  folder: SystemFolder;
  q?: string;
  unreadOnly?: boolean;
  starredOnly?: boolean;
  hasAttachment?: boolean;
  limit: number;
  offset?: number;
}

export interface JmapRawAttachment {
  blobId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  cid?: string | null;
}

export interface JmapMailboxMessage {
  jmapEmailId: string;
  threadId: string;
  folder: SystemFolder;
  from: { name?: string; address: string };
  to: Array<{ name?: string; address: string }>;
  cc: Array<{ name?: string; address: string }>;
  replyTo?: { name?: string; address: string } | null;
  deliveredTo: string;
  messageIdHeader?: string;
  inReplyTo?: string | null;
  subject: string;
  preview: string;
  receivedAt: string;
  isUnread: boolean;
  isStarred: boolean;
  hasAttachment: boolean;
  messageCount: number;
  labels: string[];
  authVerification: AuthVerificationSummary;
  rawHtml: string;
  plainText: string;
  attachments: JmapRawAttachment[];
}

export interface JmapSaveDraftInput {
  draftId?: string;
  fromAddress: string;
  fromName?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  htmlBody: string;
  textBody: string;
  inReplyToMessageId?: string;
  attachments?: Array<{
    blobId: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
  }>;
}

export interface JmapSendEmailInput extends JmapSaveDraftInput {
  draftId?: string;
}

export interface JmapUploadBlobResult {
  blobId: string;
  mimeType: string;
  sizeBytes: number;
}

export interface JmapDownloadBlobResult {
  stream: ReadableStream<Uint8Array>;
  mimeType: string;
  filename: string;
  sizeBytes?: number;
}

export interface MailProvider {
  readonly mode: 'live' | 'mock';
  getFolderCounts(ctx: AuthorizedMailboxContext): Promise<MailFolderCounts>;
  listMessages(
    ctx: AuthorizedMailboxContext,
    input: JmapQueryMessagesInput,
  ): Promise<{ items: MailListItem[]; total: number }>;
  getMessageDetail(
    ctx: AuthorizedMailboxContext,
    jmapEmailId: string,
    options: { allowRemoteImages: boolean; senderTrustedForImages: boolean },
  ): Promise<MailDetail>;
  batchUpdate(
    ctx: AuthorizedMailboxContext,
    jmapEmailIds: string[],
    action: BatchMailAction,
    targetFolder?: SystemFolder,
  ): Promise<{ updatedIds: string[]; deletedIds: string[] }>;
  saveDraft(
    ctx: AuthorizedMailboxContext,
    input: JmapSaveDraftInput,
  ): Promise<{ draftId: string; savedAt: string }>;
  sendEmail(
    ctx: AuthorizedMailboxContext,
    input: JmapSendEmailInput,
  ): Promise<{ emailId: string; submissionId: string; sentAt: string }>;
  uploadBlob(
    ctx: AuthorizedMailboxContext,
    data: Uint8Array,
    filename: string,
    mimeType: string,
  ): Promise<JmapUploadBlobResult>;
  downloadBlob(
    ctx: AuthorizedMailboxContext,
    blobId: string,
    fallbackFilename?: string,
    fallbackMimeType?: string,
  ): Promise<JmapDownloadBlobResult>;
  subscribe(
    contexts: AuthorizedMailboxContext[],
    signal: AbortSignal,
    onEvent: (event: Exclude<MailSseEvent, { event: 'hello' | 'heartbeat' }>) => void,
  ): Promise<() => void>;
}

export function buildCompositeMailId(mailboxId: string, jmapEmailId: string): string {
  return `${mailboxId}:${jmapEmailId}`;
}

export function parseCompositeMailId(compositeId: string): {
  mailboxId: string;
  jmapEmailId: string;
} | null {
  const idx = compositeId.indexOf(':');
  if (idx <= 0 || idx === compositeId.length - 1) return null;
  const mailboxId = compositeId.slice(0, idx).trim();
  const jmapEmailId = compositeId.slice(idx + 1).trim();
  if (!mailboxId || !jmapEmailId) return null;
  return { mailboxId, jmapEmailId };
}

export function formatAttachmentItem(
  mailboxId: string,
  raw: JmapRawAttachment,
  isDangerousExt: boolean,
): MailAttachmentItem {
  return {
    blobId: raw.blobId,
    filename: raw.filename,
    mimeType: raw.mimeType,
    sizeBytes: raw.sizeBytes,
    isDangerousExt,
    downloadUrl: `/api/mail/attachments/${encodeURIComponent(mailboxId)}/${encodeURIComponent(raw.blobId)}?filename=${encodeURIComponent(raw.filename)}&type=${encodeURIComponent(raw.mimeType)}`,
    ...(raw.cid ? { cid: raw.cid } : {}),
  };
}
