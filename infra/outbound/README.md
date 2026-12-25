# Stalwart 出站发信中继（Smart Host）与无缝切换方案（T4 / EMAIL-5）

本目录提供树莓派 5（ARM64）上 `stalwartlabs/stalwart:v0.15` 的出站中继配置模板、密钥安全注入叠加编排及切换/回滚脚本，用于在公网 TCP 25 入站与出站均被封锁的环境下实现高送达率多域名发信。

---

## 1. 路由架构原则

1. **站内多域名直投（`local`）**：收件域名属于本机 Stalwart 托管域名（`is_local_domain('', rcpt_domain)`）时直接本地落盘投递，**不走外部中继、不消耗 Resend / AWS SES 额度**。
2. **外域统一经 587/465 中继**：外部域名统一经 TCP `587`（STARTTLS，推荐默认）或 TCP `465`（SMTPS 隐式 TLS）转发至中继，彻底绕过 TCP 25 封锁。
3. **凭据零明文落盘至 `config.toml`**：`config.toml` 仅引用 `%{env:OUTBOUND_RELAY_SECRET}%`，真实凭据通过 `docker-compose.outbound.yml` 从权限 `600` 的 `infra/outbound/.env` 注入容器。
4. **预留阶段三营销隔离**：AWS SES 模板已预留 `relay-marketing` 路由与 `AWS_SES_CONFIG_SET_MARKETING` 变量，后续接入 Listmonk 时可直接按发件子域（如 `news.skotor.com`）隔离，不污染日常主域信誉。

---

## 2. 两套方案选型对比（Resend MVP 过渡 vs AWS SES 正式）

| 维度 | 方案 A：Resend SMTP（MVP 快速启动） | 方案 B：AWS SES SMTP（正式多域名运营） |
| :--- | :--- | :--- |
| **开通速度** | 极快（无沙盒工单，几分钟完成域名验证并对外发信） | 需提交一次退出 Sandbox 工单（通常 24 小时内获批） |
| **免费/计费门槛** | 免费档 `3,000 封/月`（上限 `100 封/天`，最多 `1` 个自定义域；多域名需 Pro `$20/月`） | 按量付费 `$0.10 / 1,000 封`，**支持无限自定义域名**，日常发信月账单常年 `< $1` |
| **营销通道隔离** | 基础单通道，不适合大规模营销 | 原生支持多 Configuration Set（`spacey-daily` / `spacey-marketing`）与独立 SNS 退信回调 |
| **底层基础设施** | 底层同样基于 AWS SES，DNS 可平滑过渡 | 原生 AWS SES，全链路可控 |
| **适用建议** | 仅需先在 `skotor.com` 单域快速跑通外发验收、暂未准备 AWS 账号时 | **多域名自建邮箱的最终主力方案**；若已有 AWS 账号建议直接一步到位 |

---

## 3. 文件清单

- `.env.example`：中继环境变量模板（实机请 `cp .env.example .env && chmod 600 .env`）
- `docker-compose.outbound.yml`：非侵入式 Compose 叠加文件，将 `.env` 中的中继密钥注入 `spacey-stalwart`
- `templates/relay-resend-mvp.toml.tmpl`：Resend SMTP（587/465）配置模板
- `templates/relay-aws-ses.toml.tmpl`：AWS SES SMTP（587/465 + Configuration Set + 预留营销通道）配置模板
- `scripts/render-outbound-config.sh`：配置渲染、安全预览（`--dry-run`）、原子切换（`--apply`）与回滚（`--rollback`）脚本
- `aws-ses-guardrails.md` & `templates/aws-budget-5usd.json`：AWS Budgets `$5` 月度告警与 SES 每日发信限额/防刷护栏指引
- `aws-ses-sandbox-exit.md`：中英文对照 AWS SES 退出沙盒工单申请模板

---

## 4. 从 Hostinger 过渡期平滑切换操作指南（待选型确认后执行）

> **安全前提**：切勿在未完成 DNS 绿灯巡检与中继凭据验证前停用 Hostinger 外发或删除 Hostinger SPF/DKIM。

### 步骤 1：在树莓派准备受保护的 `.env`

```bash
cd /opt/spacey-os/infra/outbound
cp .env.example .env
chmod 600 .env
# 编辑 .env：设置 OUTBOUND_PROFILE（resend_mvp 或 aws_ses_daily）、端口与真实凭据
```

### 步骤 2：合并目标域 DNS 并执行只读巡检

参照 `infra/dns/README.md` 在 Cloudflare 添加对应中继的 DKIM / MAIL FROM 并合并根域名 SPF（保留 Hostinger 直到切换验收完成），运行巡检确认无红灯：

```bash
node /opt/spacey-os/infra/dns/dns-check.mjs \
  --domain skotor.com \
  --channel aws_ses_daily \
  --region us-east-1 \
  --dkim-selectors <tok1>,<tok2>,<tok3>
```

### 步骤 3：先 Dry-Run 预览，再原子应用

```bash
# 1) 预览生成的 TOML 片段（零副作用）
bash /opt/spacey-os/infra/outbound/scripts/render-outbound-config.sh \
  --env-file /opt/spacey-os/infra/outbound/.env --dry-run

# 2) 应用至 /mnt/spacey-ssd/stalwart/etc/config.toml（自动备份原文件并保持 600 权限）
sudo bash /opt/spacey-os/infra/outbound/scripts/render-outbound-config.sh \
  --env-file /opt/spacey-os/infra/outbound/.env --apply

# 3) 叠加 docker-compose.outbound.yml 注入环境变量并重启 Stalwart
cd /opt/spacey-os/infra/stalwart
docker compose \
  -f docker-compose.yml \
  -f docker-compose.mail-clients.yml \
  -f ../outbound/docker-compose.outbound.yml \
  up -d stalwart
```

### 步骤 4：验收与客户端切换

1. 按 `infra/acceptance/phase1-mvp-checklist.md` 验证向 Gmail / Outlook / `mail-tester.com` 发信达到 `≥ 9/10` 分。
2. 将邮件客户端发信服务器由 `smtp.hostinger.com:465` 切换为 `mail.skotor.com:465`（SSL/TLS）或 `587`（STARTTLS），用户名仍为 `roki@skotor.com`。
3. 如遇任何异常，立即执行回滚命令并将客户端发信切回 Hostinger：
   ```bash
   sudo bash /opt/spacey-os/infra/outbound/scripts/render-outbound-config.sh \
     --rollback /mnt/spacey-ssd/stalwart/etc/config.toml.bak.<时间戳>
   docker restart spacey-stalwart
   ```
