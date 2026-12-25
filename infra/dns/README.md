# 多域名 DNS 规范模板与自动化巡检 CLI（T4 / EMAIL-5）

本目录提供 SpaceY-OS 多域名邮箱接入的标准 DNS 记录模板与零依赖自动化巡检 CLI（兼作阶段二 T6 Next.js BFF 的可复用巡检核心库）。

---

## 1. 单域名标准 DNS 清单

> **正式选型**：SpaceY-OS 已全面采用 **Amazon SES（`aws_ses_daily`）** 作为正式出站中继（Resend 方案已正式弃用，对应模板仅作历史归档）。
>
> **Cloudflare 铁律**：所有邮件相关记录（`MX`、`TXT`、`CNAME`、`mail` / `ingest` 的 `A` 记录）在 Cloudflare 中**必须设置为灰云（DNS Only / `Proxied = false`）**，否则会导致 DKIM 失效或 IMAPS/SMTPS 连接失败。

| 记录项 | 级别 | 主机名（Host） | 类型 | AWS SES 正式版值 | Resend MVP 过渡版值 |
| :--- | :---: | :--- | :---: | :--- | :--- |
| **入站 MX** | 必需 | `@` | `MX` | Cloudflare Email Routing 自动分配的 `route1/2/3.mx.cloudflare.net` | 同左 |
| **根域名 SPF** | 必需 | `@` | `TXT` | `v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all` | `v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all` |
| **DKIM** | 必需 | `<tok1..3>._domainkey` / `resend._domainkey` | `CNAME` / `TXT` | 3 条 Easy DKIM `CNAME` → `<tok>.dkim.amazonses.com` | `resend._domainkey` `TXT` `p=<RSA公钥>` |
| **DMARC** | 推荐 | `_dmarc` | `TXT` | 分阶段 `p=none` → `p=quarantine` → `p=reject`（带 `rua=`） | 同左 |
| **Custom MAIL FROM** | 推荐 / Resend 必需 | `bounce`（SES） / `send`（Resend） | `MX` + `TXT` | `MX 10 feedback-smtp.<region>.amazonses.com`<br>`TXT "v=spf1 include:amazonses.com ~all"` | `send.<domain>` 同左 |

完整可直接参考的 Zone 模板见：
- `templates/domain-dns-aws-ses.zone.tmpl`（**正式运营唯一标准模板**）
- `templates/domain-dns-resend-mvp.zone.tmpl`（`[已弃用归档]` 历史 Resend 过渡模板，新域请勿使用）

---

## 2. `skotor.com` 平滑迁移 SPF 合并规范（零中断）

当前 `skotor.com` 过渡期 SPF 为：
```text
v=spf1 include:_spf.mx.cloudflare.net include:_spf.mail.hostinger.com ~all
```

切换到 Resend 或 AWS SES 时，**严禁新增第二条 `v=spf1` 记录**（违反 RFC 7208，会导致 SPF PermError 拒信），应按三步平滑演进：

1. **双轨过渡期（不中断 Hostinger）**：合并为唯一一条 SPF：
   ```text
   v=spf1 include:_spf.mx.cloudflare.net include:_spf.mail.hostinger.com include:amazonses.com ~all
   ```
   同时保留 `hostingermail-{a,b,c}._domainkey`，并新增 SES Easy DKIM（或 Resend `resend._domainkey`）及 `bounce.skotor.com` / `send.skotor.com`。
2. **完成 Stalwart 切换并稳定观察 7–14 天**：确认客户端发信均已走 `mail.skotor.com:465/587` → Stalwart → SES/Resend，且 `mail-tester.com` ≥ `9/10`。
3. **清理旧服务商记录**：停用 Hostinger 后，从 SPF 中移除 `include:_spf.mail.hostinger.com`，并删除 3 条 `hostingermail-*._domainkey` 与 `autoconfig`/`autodiscover` 记录。

---

## 3. DMARC 分阶段收紧路线

| 阶段 | 建议周期 | 记录内容 | 目标 |
| :--- | :---: | :--- | :--- |
| **阶段 1（观察）** | 7–14 天 | `v=DMARC1; p=none; rua=mailto:dmarc@<domain>; fo=1` | 只收聚合报告、不拦截，确认合法发信 100% 通过 SPF/DKIM 对齐 |
| **阶段 2（隔离）** | 7–14 天 | `v=DMARC1; p=quarantine; pct=25; rua=mailto:dmarc@<domain>` → 逐步调至 `pct=100` | 未对齐伪造邮件进入垃圾箱，观察零误杀 |
| **阶段 3（严格拒绝）** | 长期 | `v=DMARC1; p=reject; pct=100; rua=mailto:dmarc@<domain>` | 最大化品牌防仿冒与大厂收件箱信誉分 |

> 提示：如需接收 `dmarc@<domain>` 报告，请先在 Stalwart 中将该地址设为管理员邮箱别名，并同步加入 VPS Edge Spooler 白名单。

---

## 4. 阶段三营销子域隔离预留（规范对齐）

未来接入 Listmonk 邮件营销时，**严禁直接使用日常通信主域（如 `skotor.com`）群发**，应独立配置营销子域（如 `news.skotor.com`）：
- 独立 AWS SES Domain Identity（`news.skotor.com`）+ 独立 Easy DKIM（3 条 CNAME）；
- 独立 Custom MAIL FROM（`bounce.news.skotor.com`）；
- 独立 AWS SES Configuration Set（`spacey-marketing`），与日常主通道 `spacey-daily` 物理隔离信誉指标。

---

## 5. DNS 自动化巡检 CLI 使用方式

要求 **Node.js >= 18**（零外部依赖，树莓派 5 ARM64、Linux、macOS、Windows 通用）。

```bash
# 1. 巡检 skotor.com 当前 Hostinger 过渡状态
node infra/dns/dns-check.mjs --domain skotor.com --channel hostinger_transition

# 2. 巡检目标域名的 AWS SES 就绪度（传入 SES 控制台提供的 3 个 Easy DKIM Token）
node infra/dns/dns-check.mjs \
  --domain skotor.com \
  --channel aws_ses_daily \
  --region us-east-1 \
  --dkim-selectors tok1,tok2,tok3

# 3. 巡检 Resend MVP 配置
node infra/dns/dns-check.mjs --domain skotor.com --channel resend_mvp --region us-east-1

# 4. 批量巡检多个域名并输出 BFF 契约 JSON（严格模式）
node infra/dns/dns-check.mjs \
  --domain skotor.com \
  --domain brand2.com \
  --channel aws_ses_daily \
  --json --strict
```

### 在阶段二 Next.js BFF（T6）中直接复用

核心库 `infra/dns/lib/dns-inspector.mjs` 及类型声明 `lib/dns-inspector.d.ts` 输出字段已严格对齐 `docs/design/bff-api-contracts.md` 中的 `DnsRecordCheck` / `DnsHealthLevel`：

```ts
import { inspectDomainDns } from '@/infra/dns/lib/dns-inspector.mjs';

const report = await inspectDomainDns({
  domain: 'skotor.com',
  outboundChannel: 'aws_ses_daily',
  region: 'us-east-1',
  dkimSelectors: ['tok1', 'tok2', 'tok3'],
});
// report.dnsHealth: 'red' | 'yellow' | 'green'
// report.sendingEnabled: boolean
// report.records: DnsRecordCheck[]
```

### 运行单元测试

```bash
node --test infra/dns/test/dns-inspector.test.mjs
```
