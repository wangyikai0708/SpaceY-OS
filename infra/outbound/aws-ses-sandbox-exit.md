# AWS SES 退出沙盒（Production Access）工单申请模板（中英文对照）

AWS SES 新开通账号默认处于 **Sandbox（沙盒模式）**，仅允许向已手动验证的收件地址发信（限额 200 封/24h）。提交生产访问申请前，请确保已完成以下 3 项前置准备，以实现**一次过审**：

- [ ] 至少 1 个自有域名（如 `skotor.com`）已在 SES 完成 **Verified Identity**、**Easy DKIM（3 条 CNAME）** 与 **Custom MAIL FROM（`bounce.skotor.com`）** 验证；
- [ ] DNS 已发布 `SPF`（含 `include:amazonses.com`）与 `DMARC`（`v=DMARC1; p=none` 或更严，带 `rua`）；
- [ ] 已创建 `spacey-daily` Configuration Set，启用 Account-level Suppression List，并配置 SNS Bounce / Complaint 通知。

---

## 1. AWS 控制台表单字段速填

| 表单字段 | 推荐填写值 |
| :--- | :--- |
| **Mail type** | `Transactional`（阶段一日常通信与系统通知，切勿在未准备营销列表合规证明前选 Marketing） |
| **Website URL** | `https://skotor.com`（确保可正常访问，非空白报错页） |
| **Additional contacts** | 填写管理员真实邮箱（如 `roki@skotor.com`） |
| **Preferred contact language** | `English`（审核队列响应最快，通常 6–24 小时） |
| **Acknowledgement** | 勾选确认遵守 AWS Acceptable Use Policy 与退信/投诉监控要求 |

---

## 2. Use Case Description 申请文案（英文提交版）

> 直接复制下方英文段落，将尖括号 `<...>` 内的信息替换为你的实际内容后提交：

```text
1. Purpose and Sending Architecture
We operate a self-hosted personal and small-team multi-domain email server (Stalwart Mail Server) for our own registered brand domains (starting with skotor.com). Because our hosting network restricts outbound TCP port 25, we use Amazon SES (SMTP over TLS port 587/465) strictly as an authenticated smart-host relay for day-to-day person-to-person business correspondence and essential account/system notifications (e.g., password resets, login alerts, and backup notifications). We do NOT send unsolicited bulk email, purchased-list campaigns, or cold outreach.

2. Recipient Acquisition and Consent
All recipients are direct personal/business contacts who initiated communication with us, existing collaborators, or internal team members/users who explicitly opted in on our own domains. Every outbound message originates from an authenticated mailbox user managed exclusively by us; open relaying is strictly disabled.

3. Email Authentication and Deliverability Hygiene
Every sending domain hosted on our server is configured with full DNS authentication prior to enabling outbound mail:
- SPF authorizing Amazon SES (include:amazonses.com) with ~all
- AWS SES Easy DKIM (2048-bit RSA CNAMEs)
- Custom MAIL FROM domain (bounce.<domain>) aligned with SPF
- DMARC policy (starting with p=none + rua reporting during initial verification, progressing to p=quarantine and p=reject)

4. Bounce, Complaint, and Rate-Limit Handling
- We use a dedicated SES Configuration Set ("spacey-daily") with Require TLS and the AWS SES Account-level Suppression List enabled to automatically block future deliveries to hard-bounced or complained addresses.
- Amazon SNS notifications for Bounces and Complaints are configured so any delivery anomaly is reviewed immediately and invalid addresses are removed.
- On the mail server (Stalwart), strict per-user and per-domain rate limits (default 50/hour and 200/day per mailbox) and authentication controls prevent compromised accounts from generating high-volume traffic.

5. Expected Sending Volume
- Initial volume: approximately 20–100 emails per day across 1–5 owned domains.
- Peak rate: fewer than 5 emails per second.
We request production access with a modest initial daily quota (e.g., 5,000–10,000 emails/24h) sufficient for our daily communication needs.
```

---

## 3. 中文对照版（供内部审核与核对）

```text
1. 发信用途与系统架构
我们为自有品牌域名（首批为 skotor.com）搭建了面向个人及小团队的自托管多域名邮箱服务器（Stalwart Mail Server）。由于所在网络限制 TCP 25 出站端口，我们仅将 Amazon SES（经 TLS 587/465 SMTP 认证）作为出站 Smart Host 中继，用于日常一对一业务/个人通信以及必要的系统通知（如密码重置、安全登录提醒与备份告警）。我们绝不发送未经许可的群发邮件、购买名单营销或冷开发邮件。

2. 收件人来源与许可机制
所有收件人均为与我们存在直接业务/个人往来的联系人、既有合作伙伴，或明确在自有域名服务中注册授权的内部成员。所有外发邮件均来自我们独家管控并经过严格身份认证的邮箱账号，服务器已彻底禁用开放中继（Open Relay）。

3. 邮件身份认证与送达率规范
每个接入域名在启用外发前均强制完成全套 DNS 认证配置：
- 包含 Amazon SES（include:amazonses.com ~all）的唯一合法 SPF 记录；
- AWS SES Easy DKIM（2048 位 RSA CNAME）；
- 独立 Custom MAIL FROM 子域（bounce.<domain>）实现 SPF 对齐；
- DMARC 策略（初期 p=none 并启用 rua 聚合报告监控，稳定后逐步收紧至 p=quarantine 与 p=reject）。

4. 退信、投诉与防滥用限流机制
- 已配置专用 SES Configuration Set（"spacey-daily"），强制启用 TLS 与 AWS SES 账号级抑制列表（Suppression List），自动拦截历史硬退信与投诉地址；
- 已配置 Amazon SNS 退信与投诉告警，第一时间人工核查并移除失效地址；
- 在邮件服务端（Stalwart）配置了严格的按账号与按域名双维度发信频率限流（默认单邮箱 50 封/小时、200 封/天），防止凭据异常导致刷量。

5. 预期发信规模
- 初期日均发信量：约 20–100 封/天（覆盖 1–5 个自有域名）；
- 峰值速率：低于 5 封/秒。
申请开通生产权限并授予适度的初始每日限额（如 5,000–10,000 封/24 小时），以满足日常通信需求。
```

---

## 4. 审核常见追问应对提示

若 AWS Trust & Safety 团队回复要求补充细节，通常关注以下三点（用简短英文如实回复即可）：
1. **如何避免误发到已退信地址**：再次说明已开启 SES Account-level Suppression List，且个人通信对象均为手工联系的已知联系人，没有自动批量导入名单。
2. **未来是否做营销**：说明当前阶段仅做日常通信；若未来开展订阅简报，将使用独立子域（如 `news.skotor.com`）、独立 Configuration Set（`spacey-marketing`）、双确认（Double Opt-In）与 RFC 8058 一键退订机制。
3. **网站内容核查**：确保 `https://skotor.com` 在审核期间可正常打开（返回 HTTP 200，非 502/404 占位页）。
