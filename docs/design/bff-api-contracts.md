# SpaceY-OS 前后端 BFF 接口与数据结构草案（面向 T6 / T7）

本文档为阶段二 **T6（Next.js + BFF + 多域名账号管理）** 与 **T7（JMAP 统一收件箱与收发客户端）** 约定统一的前后端数据契约，确保 UI 交互、安全边界与底层 Stalwart / VPS Edge Spooler 联动无缝衔接。

---

## 1. 安全边界与通用规范

1. **零凭据暴露原则**：
   - 浏览器端**严禁**直接访问 Stalwart JMAP/Admin 端口，也**严禁**下发 Stalwart Admin Token、用户邮箱明文密码或 VPS HMAC 密钥。
   - 前端与 BFF 之间仅使用 `HttpOnly; Secure; SameSite=Lax` 的 Session Cookie 鉴权，写操作（`POST / PATCH / DELETE`）校验 Origin/CSRF Token。
2. **统一响应与错误格式**：

```ts
export interface ApiResponse<T> {
  data: T;
  meta?: {
    requestId: string;
    nextCursor?: string | null;
    hasMore?: boolean;
  };
}

export interface ApiErrorResponse {
  error: {
    code:
      | 'UNAUTHORIZED'
      | 'MFA_REQUIRED'
      | 'FORBIDDEN'
      | 'VALIDATION_ERROR'
      | 'DOMAIN_ALREADY_EXISTS'
      | 'DOMAIN_DNS_NOT_READY'
      | 'MAILBOX_ALREADY_EXISTS'
      | 'SPOOLER_SYNC_DEGRADED'
      | 'ATTACHMENT_SIZE_EXCEEDED'
      | 'RATE_LIMITED'
      | 'UPSTREAM_STALWART_ERROR';
    message: string; // 面向前端直接可读的简体中文提示
    details?: Record<string, unknown>;
  };
}
```

---

## 2. 核心领域 TypeScript 数据结构

### 2.1 鉴权与工作区用户（T6）

```ts
export type WorkspaceRole = 'owner' | 'admin' | 'member';

export interface CurrentUser {
  id: string;
  email: string;
  displayName: string;
  role: WorkspaceRole;
  mfaEnabled: boolean;
  mfaRequired: boolean; // 管理员强制开启
  authorizedMailboxes: MailboxSummary[]; // 当前用户有权在统一收件箱收发的邮箱
  appearance: AppearanceConfig;
}

export interface MailboxSummary {
  id: string;
  address: string;         // 如 hi@brandA.com
  localPart: string;       // hi
  domainId: string;
  domainName: string;      // brandA.com
  badgeColor: DomainColorPreset | string;
  displayName: string;
  unreadCount: number;
  status: MailboxStatus;
  defaultSignatureHtml: string;
}
```

### 2.2 域名与 DNS 绿灯巡检（T6）

```ts
export type DomainColorPreset =
  | 'violet' | 'sky' | 'emerald' | 'amber'
  | 'rose' | 'teal' | 'orange' | 'slate';

export type DnsHealthLevel = 'red' | 'yellow' | 'green';
export type DnsRecordStatus = 'pass' | 'warn' | 'fail' | 'pending';
export type OutboundChannel = 'aws_ses_daily' | 'resend_mvp';

export interface DnsRecordCheck {
  key: 'mx' | 'spf' | 'dkim' | 'dmarc' | 'mail_from';
  required: boolean; // mx, spf, dkim 为 true；dmarc, mail_from 为推荐项
  type: 'MX' | 'TXT' | 'CNAME';
  host: string;      // 如 "@", "_dmarc", "s1._domainkey"
  expectedValue: string;
  observedValues: string[];
  status: DnsRecordStatus;
  hint?: string;     // 失败或黄灯时的修复指引
}

export interface DomainItem {
  id: string;
  name: string;                  // brandA.com
  brandName: string;             // Brand A
  badgeColor: DomainColorPreset | string;
  logoUrl?: string | null;
  outboundChannel: OutboundChannel;
  dnsHealth: DnsHealthLevel;     // red | yellow | green
  sendingEnabled: boolean;       // red 状态下强制 false
  mailboxCount: number;
  records: DnsRecordCheck[];
  lastCheckedAt: string | null;  // ISO 8601
  createdAt: string;
}
```

### 2.3 邮箱账号、别名与停用策略（T6）

```ts
export type MailboxStatus =
  | 'active'
  | 'suspended_reject'   // 策略 A：直接拒收 (550 5.1.1)
  | 'suspended_archive'; // 策略 B：只读归档

export type SpoolerSyncStatus = 'synced' | 'pending' | 'failed';

export interface MailboxItem {
  id: string;
  domainId: string;
  domainName: string;
  address: string;
  displayName: string;
  aliases: string[];             // 如 ["hello@brandA.com", "info@brandA.com"]
  quotaBytes: number;            // 0 表示不限
  usedBytes: number;
  status: MailboxStatus;
  archiveForwardTo?: string | null; // 仅 suspended_archive 可选转发地址
  spoolerSyncStatus: SpoolerSyncStatus;
  boundUserIds: string[];        // 授权访问该邮箱的平台用户
  dailySendLimit: number;        // 默认 200
  createdAt: string;
  suspendedAt?: string | null;
}

export interface SuspendMailboxPayload {
  strategy: 'reject' | 'archive';
  archiveForwardTo?: string; // strategy='archive' 时可选
  reason?: string;
}
```

### 2.4 统一收件箱、安全读信与写信（T7）

```ts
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
  id: string;              // BFF 复合 ID，如 `${mailboxId}:${jmapEmailId}`
  threadId: string;
  mailboxId: string;
  mailboxAddress: string;  // 收件归属账号，如 hi@brandA.com
  domainId: string;
  domainName: string;
  domainBadgeColor: string;
  from: { name?: string; address: string };
  to: Array<{ name?: string; address: string }>;
  subject: string;
  preview: string;         // 纯文本摘要（≤ 160 字）
  receivedAt: string;      // ISO 8601
  isUnread: boolean;
  isStarred: boolean;
  hasAttachment: boolean;
  messageCount: number;    // 同一会话内邮件数
  labels: string[];
}

export interface MailDetail extends MailListItem {
  cc: Array<{ name?: string; address: string }>;
  replyTo?: { name?: string; address: string } | null;
  deliveredTo: string;     // 回复时默认匹配为 From 的核心依据
  authVerification: AuthVerificationSummary;
  sanitizedHtml: string;   // BFF 侧二次净化后的安全 HTML（外链图片占位由前端/参数控制）
  plainText: string;
  blockedRemoteImageCount: number;
  senderTrustedForImages: boolean;
  attachments: Array<{
    blobId: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    isDangerousExt: boolean; // .exe/.js/.html 等触发二次确认
    downloadUrl: string;     // /api/mail/attachments/{mailboxId}/{blobId}
  }>;
}

export interface SendMailPayload {
  fromMailboxId: string;   // 必须在当前用户授权列表内，且所属域名 sendingEnabled=true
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
```

### 2.5 主题与品牌自定义配置（T6 / T7 共用）

```ts
export interface AppearanceConfig {
  mode: 'system' | 'light' | 'dark';                              // 默认 'light'
  accent: 'monochrome' | 'indigo' | 'emerald' | 'amber' | string; // 默认 'monochrome'（黑白灰）
  domainBadgeStyle: 'mono_dot' | 'tinted_pill';                   // 默认 'mono_dot'（纯白胶囊+色点）
  layout: 'three_pane' | 'minimal_list';                          // 默认 'three_pane'（三栏视图）
  density: 'compact' | 'comfortable' | 'spacious';                // 默认 'comfortable'
  radius: 'soft_pill' | 'balanced' | 'sharp';                     // 默认 'soft_pill'（圆润大圆角）
  workspaceBrand?: {
    appName: string;
    logoUrl?: string | null;
    loginSubtitle?: string;
  };
}
```

---

## 3. BFF API 端点清单

### 3.1 鉴权与安全（T6）

| 方法 | 路径 | 说明 |
| :---: | :--- | :--- |
| `POST` | `/api/auth/login` | 账号密码校验；若需 MFA 返回 `nextStep: "mfa"` |
| `POST` | `/api/auth/mfa/verify` | 提交 6 位 TOTP 码或一次性恢复码完成登录 |
| `POST` | `/api/auth/mfa/enroll` | 生成 TOTP 密钥/二维码与恢复码（管理员强制） |
| `POST` | `/api/auth/logout` | 销毁当前会话 Cookie |
| `GET` | `/api/auth/me` | 获取 `CurrentUser`（含授权邮箱、未读统计与外观配置） |

### 3.2 多域名与账号管理（T6，需 Admin 权限）

| 方法 | 路径 | 说明 |
| :---: | :--- | :--- |
| `GET` | `/api/admin/domains` | 获取域名列表与 DNS 健康度汇总 |
| `POST` | `/api/admin/domains` | 新增域名并生成推荐 MX/SPF/DKIM/DMARC/MAIL FROM 记录 |
| `POST` | `/api/admin/domains/:id/check-dns` | 实时触发 DNS 巡检，更新红/黄/绿状态并返回逐项结果 |
| `PATCH` | `/api/admin/domains/:id` | 更新域名品牌色、Logo、默认发信通道、默认签名与启用开关 |
| `GET` | `/api/admin/mailboxes` | 分页查询多域名邮箱账号（支持按域名、状态、关键词过滤） |
| `POST` | `/api/admin/mailboxes` | 创建 Stalwart Principal + 别名 + 授权绑定 + 触发 VPS Spooler 白名单同步 |
| `PATCH` | `/api/admin/mailboxes/:id` | 修改显示名、配额、别名、每日发信上限或授权用户 |
| `POST` | `/api/admin/mailboxes/:id/suspend` | 执行停用策略（`reject` 或 `archive`），同步 Stalwart 与 VPS 白名单 |
| `POST` | `/api/admin/mailboxes/:id/restore` | 恢复已停用账号 |
| `DELETE` | `/api/admin/mailboxes/:id` | 永久删除账号（需携带确认邮箱名） |
| `GET` | `/api/admin/audit-logs` | 查询管理与安全审计日志 |

### 3.3 统一收件箱、安全读信、写信与实时推送（T7）

| 方法 | 路径 | 说明 |
| :---: | :--- | :--- |
| `GET` | `/api/mail/messages` | 统一收件箱 / 按域名 / 单账号聚合查询（`scope`, `folder`, `q`, `unread`, `hasAttachment`, `cursor`, `limit`） |
| `GET` | `/api/mail/messages/:id` | 获取邮件详情与安全清洗正文（支持 `?loadRemoteImages=1`） |
| `PATCH` | `/api/mail/messages/batch` | 批量标记已读/未读、星标、归档、移至垃圾箱/回收站 |
| `POST` | `/api/mail/trusted-senders` | 将发件人加入「始终信任外链图片」白名单 |
| `POST` | `/api/mail/attachments/upload` | 流式上传附件至 Stalwart Blob（强校验单封总大小 ≤ 25 MiB） |
| `GET` | `/api/mail/attachments/:mailboxId/:blobId` | 权限校验后流式代理下载附件 |
| `PUT` | `/api/mail/drafts` | 保存/更新草稿（前端 3 秒防抖调用） |
| `POST` | `/api/mail/send` | 通过授权 `fromMailboxId` 经 Stalwart JMAP Submission 发送邮件 |
| `GET` | `/api/mail/events` | **SSE 实时推送流**（聚合当前用户全部授权邮箱的 JMAP EventSource） |
| `PATCH` | `/api/settings/appearance` | 持久化个人或工作区默认 `AppearanceConfig` |

### 3.4 SSE 事件载荷协议（`/api/mail/events`）

```text
event: hello
data: {"serverTime":"2026-12-22T02:00:00Z","connectedMailboxes":4}

event: email.created
data: {"message":{...MailListItem},"unreadDelta":1,"mailboxId":"mbx_01","domainId":"dom_branda"}

event: email.updated
data: {"id":"mbx_01:M102","isUnread":false,"folder":"archive"}

event: heartbeat
data: {"ts":1766368830}
```
