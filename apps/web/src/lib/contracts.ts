// Unified SpaceY-OS BFF TypeScript Contracts (Aligned with docs/design/bff-api-contracts.md)

export type ApiErrorCode =
  | 'UNAUTHORIZED'
  | 'MFA_REQUIRED'
  | 'FORBIDDEN'
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'DOMAIN_ALREADY_EXISTS'
  | 'DOMAIN_DNS_NOT_READY'
  | 'MAILBOX_ALREADY_EXISTS'
  | 'SPOOLER_SYNC_DEGRADED'
  | 'ATTACHMENT_SIZE_EXCEEDED'
  | 'RATE_LIMITED'
  | 'UPSTREAM_STALWART_ERROR'
  | 'INTERNAL_ERROR';

export interface ApiResponse<T> {
  data: T;
  meta?: {
    requestId: string;
    nextCursor?: string | null;
    hasMore?: boolean;
    total?: number;
    warning?: string;
  };
}

export interface ApiErrorResponse {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

// ---------------------------------------------------------------------------
// 2.1 Auth & Workspace Users (T6)
// ---------------------------------------------------------------------------

export type WorkspaceRole = 'owner' | 'admin' | 'member';

export interface MailboxSummary {
  id: string;
  address: string;
  localPart: string;
  domainId: string;
  domainName: string;
  domainBrandName?: string;
  badgeColor: DomainColorPreset | string;
  displayName: string;
  unreadCount: number;
  status: MailboxStatus;
  defaultSignatureHtml: string;
  aliases?: string[];
  sendingEnabled?: boolean;
  canSend?: boolean;
  dnsHealth?: DnsHealthLevel;
}

export interface CurrentUser {
  id: string;
  email: string;
  displayName: string;
  role: WorkspaceRole;
  mfaEnabled: boolean;
  mfaRequired: boolean;
  authorizedMailboxes: MailboxSummary[];
  appearance: AppearanceConfig;
  csrfToken?: string;
}

export interface LoginResponseData {
  nextStep: 'done' | 'mfa' | 'mfa_enroll';
  mfaRequired: boolean;
  mfaEnrolled: boolean;
  user?: CurrentUser;
}

export interface MfaEnrollData {
  secret: string;
  otpauthUri: string;
  qrCodeDataUrl: string;
  recoveryCodes: string[];
}

export interface WorkspaceUserOption {
  id: string;
  email: string;
  displayName: string;
  role: WorkspaceRole;
  isActive: boolean;
  mfaEnabled: boolean;
}

// ---------------------------------------------------------------------------
// 2.2 Domains & Real-time DNS Green-light Inspection (T6)
// ---------------------------------------------------------------------------

export type DomainColorPreset =
  | 'violet'
  | 'sky'
  | 'emerald'
  | 'amber'
  | 'rose'
  | 'teal'
  | 'orange'
  | 'obsidian'
  | 'slate';

export type DnsHealthLevel = 'red' | 'yellow' | 'green';
export type DnsRecordStatus = 'pass' | 'warn' | 'fail' | 'pending';
export type OutboundChannel = 'aws_ses_daily' | 'resend_mvp';

export interface DnsRecordCheck {
  key: 'mx' | 'spf' | 'dkim' | 'dmarc' | 'mail_from';
  required: boolean;
  type: 'MX' | 'TXT' | 'CNAME';
  host: string;
  expectedValue: string;
  observedValues: string[];
  status: DnsRecordStatus;
  hint?: string;
}

export interface DomainItem {
  id: string;
  name: string;
  brandName: string;
  badgeColor: DomainColorPreset | string;
  logoUrl?: string | null;
  notes?: string;
  defaultQuotaBytes: number;
  defaultSignatureHtml?: string;
  dkimSelector: string;
  dkimSelectors: string[];
  mailFromSubdomain: string;
  sesRegion?: string;
  outboundChannel: OutboundChannel;
  dnsHealth: DnsHealthLevel;
  sendingEnabled: boolean;
  mailboxCount: number;
  records: DnsRecordCheck[];
  lastCheckedAt: string | null;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// 2.3 Mailboxes, Aliases & Suspension Policies (T6)
// ---------------------------------------------------------------------------

export type MailboxStatus = 'active' | 'suspended_reject' | 'suspended_archive';
export type SpoolerSyncStatus = 'synced' | 'pending' | 'failed';

export interface MailboxItem {
  id: string;
  domainId: string;
  domainName: string;
  domainBadgeColor?: DomainColorPreset | string;
  address: string;
  localPart: string;
  displayName: string;
  aliases: string[];
  quotaBytes: number;
  usedBytes: number;
  status: MailboxStatus;
  archiveForwardTo?: string | null;
  spoolerSyncStatus: SpoolerSyncStatus;
  spoolerLastError?: string | null;
  spoolerSyncedAt?: string | null;
  boundUserIds: string[];
  dailySendLimit: number;
  defaultSignatureHtml?: string;
  createdAt: string;
  suspendedAt?: string | null;
}

export interface SuspendMailboxPayload {
  strategy: 'reject' | 'archive';
  archiveForwardTo?: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// 2.4 Unified Inbox & Safe Mail Reading (Reserved for T7)
// ---------------------------------------------------------------------------

export type MailScope =
  | { type: 'unified' }
  | { type: 'domain'; domainId: string }
  | { type: 'mailbox'; mailboxId: string };

export type SystemFolder = 'inbox' | 'sent' | 'drafts' | 'archive' | 'spam' | 'trash';

export interface AuthVerificationSummary {
  spf: 'pass' | 'fail' | 'neutral' | 'none';
  dkim: 'pass' | 'fail' | 'none';
  dmarc: 'pass' | 'fail' | 'none';
}

export interface MailListItem {
  id: string;
  threadId: string;
  mailboxId: string;
  mailboxAddress: string;
  domainId: string;
  domainName: string;
  domainBadgeColor: string;
  from: { name?: string; address: string };
  to: Array<{ name?: string; address: string }>;
  subject: string;
  preview: string;
  receivedAt: string;
  isUnread: boolean;
  isStarred: boolean;
  hasAttachment: boolean;
  messageCount: number;
  labels: string[];
  folder?: SystemFolder;
}

export interface MailAttachmentItem {
  blobId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  isDangerousExt: boolean;
  downloadUrl: string;
  cid?: string | null;
}

export interface MailThreadMessageSummary {
  id: string;
  from: { name?: string; address: string };
  to: Array<{ name?: string; address: string }>;
  cc: Array<{ name?: string; address: string }>;
  subject: string;
  preview: string;
  receivedAt: string;
  isUnread: boolean;
  hasAttachment: boolean;
}

export interface MailDetail extends MailListItem {
  cc: Array<{ name?: string; address: string }>;
  replyTo?: { name?: string; address: string } | null;
  deliveredTo: string;
  messageIdHeader?: string;
  inReplyTo?: string | null;
  authVerification: AuthVerificationSummary;
  sanitizedHtml: string;
  plainText: string;
  blockedRemoteImageCount: number;
  senderTrustedForImages: boolean;
  attachments: MailAttachmentItem[];
  threadMessages?: MailThreadMessageSummary[];
}

export interface SendMailPayload {
  fromMailboxId: string;
  fromAddress?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  htmlBody: string;
  textBody: string;
  inReplyToMessageId?: string;
  draftId?: string;
  attachmentIds?: string[];
}

export interface DraftMailPayload {
  draftId?: string;
  fromMailboxId: string;
  fromAddress?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  htmlBody: string;
  textBody: string;
  inReplyToMessageId?: string;
  attachmentIds?: string[];
}

export interface DraftMailResponse {
  draftId: string;
  mailboxId: string;
  savedAt: string;
}

export type BatchMailAction =
  | 'mark_read'
  | 'mark_unread'
  | 'star'
  | 'unstar'
  | 'archive'
  | 'trash'
  | 'spam'
  | 'move'
  | 'delete_forever';

export interface BatchMailActionPayload {
  ids: string[];
  action: BatchMailAction;
  targetFolder?: SystemFolder;
}

export interface UploadedAttachment {
  id: string;
  blobId: string;
  mailboxId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  isDangerousExt: boolean;
  inline?: boolean;
  downloadUrl: string;
}

export interface MailFolderCounts {
  inbox: number;
  unread: number;
  starred: number;
  sent: number;
  drafts: number;
  archive: number;
  spam: number;
  trash: number;
}

export interface MailMessagesResponseData {
  items: MailListItem[];
  counts: MailFolderCounts;
  mailboxUnread: Record<string, number>;
  mode: 'live' | 'mock';
}

export type MailSseEvent =
  | {
      event: 'hello';
      data: {
        serverTime: string;
        connectedMailboxes: number;
        mode: 'live' | 'mock';
      };
    }
  | {
      event: 'email.created';
      data: {
        message: MailListItem;
        unreadDelta: number;
        mailboxId: string;
        domainId: string;
      };
    }
  | {
      event: 'email.updated';
      data: {
        id: string;
        mailboxId: string;
        isUnread?: boolean;
        isStarred?: boolean;
        folder?: SystemFolder;
        deleted?: boolean;
      };
    }
  | {
      event: 'heartbeat';
      data: {
        ts: number;
      };
    };

// ---------------------------------------------------------------------------
// 2.5 Theme & Brand Appearance Config (T6 / T7 Shared)
// ---------------------------------------------------------------------------

export interface WorkspaceBrandConfig {
  appName: string;
  logoUrl?: string | null;
  loginSubtitle?: string;
}

export interface AppearanceConfig {
  mode: 'system' | 'light' | 'dark';
  accent: 'monochrome' | 'indigo' | 'emerald' | 'amber' | string;
  domainBadgeStyle: 'mono_dot' | 'tinted_pill';
  layout: 'three_pane' | 'minimal_list';
  density: 'compact' | 'comfortable' | 'spacious';
  radius: 'soft_pill' | 'balanced' | 'sharp';
  workspaceBrand?: WorkspaceBrandConfig;
}

export const DEFAULT_APPEARANCE_CONFIG: AppearanceConfig = {
  mode: 'light',
  accent: 'monochrome',
  domainBadgeStyle: 'mono_dot',
  layout: 'three_pane',
  density: 'comfortable',
  radius: 'soft_pill',
  workspaceBrand: {
    appName: 'SpaceY Mail',
    logoUrl: null,
    loginSubtitle: '统一管理您的全部自有域名邮箱',
  },
};

// ---------------------------------------------------------------------------
// Edge Spooler Queue & Audit Logs (T6 Admin Overview & Audit)
// ---------------------------------------------------------------------------

export interface SpoolerQueueStats {
  pendingCount: number;
  deliveringCount: number;
  retryCount: number;
  deadCount: number;
  deliveredTotal: number;
  queuedTotal: number;
  oldestPendingAgeSeconds: number | null;
  backlogThresholdSeconds: number;
  backlogAlertActive: boolean;
  uptimeSeconds: number;
  memoryRssBytes: number;
  heapUsedBytes: number;
}

export interface SpoolerOverview {
  reachable: boolean;
  error?: string;
  stats: SpoolerQueueStats | null;
  whitelistVersion: number | null;
  whitelistCount: number | null;
  pendingSyncMailboxes: number;
  failedSyncMailboxes: number;
  stalwartHealthy: boolean;
}

export interface AuditLogItem {
  id: string;
  actorUserId: string | null;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
  metadata: Record<string, unknown>;
  ipAddress: string | null;
  createdAt: string;
}
