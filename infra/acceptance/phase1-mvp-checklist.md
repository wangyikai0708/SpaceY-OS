# 阶段一（MVP）多域名收发闭环与容错完整验收清单（T4 / EMAIL-5）

本清单用于验收 SpaceY-OS 阶段一（T1–T4）端到端交付质量。所有前置自动化体检可通过 `infra/acceptance/scripts/verify-phase1-mvp.sh` 一键执行，真实外部邮箱收发与断网演练按以下四大关口逐项打勾留痕。

---

## 0. 自动化前置体检（先跑脚本）

在树莓派或运维机执行只读检查（不修改任何线上配置）：

```bash
bash infra/acceptance/scripts/verify-phase1-mvp.sh \
  --domain skotor.com \
  --channel aws_ses_daily \
  --region us-east-1 \
  --dkim-selectors <tok1>,<tok2>,<tok3> \
  --mail-host mail.skotor.com \
  --spooler-url https://ingest.skotor.com:8443/healthz
```

确认脚本输出 `FAIL=0` 后，进入以下 4 项端到端验收。

---

## 关口 1：多域名公网入站收信（目标：≤ 10 秒送达 + 验签通过 + 未知地址 550）

> 验收对象：至少 **2 个自有域名**的新建邮箱（如域名 A `roki@skotor.com`、域名 B `test@<domain2>`；若当前暂仅有 `skotor.com`，先完成 `roki@skotor.com` + 别名 `yikai@skotor.com`，第二域名接入后补测同步骤）。

- [ ] **1.1 DNS 绿灯**：目标域名均通过 `infra/dns/dns-check.mjs`，MX 指向 Cloudflare Email Routing。
- [ ] **1.2 Gmail → 自有域名 A/B 入站**：
  - 从外部 Gmail 向 2 个自有域名邮箱各发 1 封带中文正文与小附件的测试信。
  - **预期**：`10 秒内`进入各自 Stalwart `INBOX`；VPS Edge Spooler 日志显示 `smtpCode: 250`；邮件原文头中 `Authentication-Results` 的 `spf=pass`、`dkim=pass`、`dmarc=pass`。
- [ ] **1.3 QQ 邮箱 → 自有域名 A/B 入站**：
  - 从 QQ 邮箱向上述地址发信，确认编码无乱码、`10 秒内`入箱。
- [ ] **1.4 边缘未知地址拒收（防垃圾邮件占满队列）**：
  - 从外部邮箱向不存在的地址（如 `no-such-user-check@skotor.com`）发信。
  - **预期**：Cloudflare Worker 边缘直接返回 `550 5.1.1 User unknown` 退信，VPS Edge Spooler SQLite 不入队。

---

## 关口 2：多域名出站送达率与站内直投（目标：进主收件箱 + `mail-tester.com` ≥ 9/10）

- [ ] **2.1 站内多域名直投（不消耗中继额度）**：
  - 在本机 Stalwart 内部从域名 A 邮箱发信至域名 B 邮箱（或同域另一账号）。
  - **预期**：Stalwart 日志显示命中 `local` 本地路由直接入箱，Resend / AWS SES 控制台发送计数 **+0**。
- [ ] **2.2 自有域名 → Gmail 主收件箱**：
  - 经 `mail.skotor.com:465`（或 `587`）→ Stalwart → Resend / AWS SES 向个人 Gmail 发信（自然文本内容，避免仅写 "test" 触发内容误判）。
  - **预期**：落入 **主收件箱（Primary Inbox）** 而非垃圾邮件；点击「显示原始邮件」，确认 `SPF: PASS`、`DKIM: PASS`、`DMARC: PASS`。
- [ ] **2.3 自有域名 → Outlook / Hotmail 主收件箱**：
  - 同上向 Outlook/Hotmail 发信，确认送达且认证全部通过。
- [ ] **2.4 `mail-tester.com` 综合评分 ≥ 9/10**：
  - 打开 `https://www.mail-tester.com/` 获取一次性测试地址，从自有域名发送一封完整格式邮件（含合理主题、正文与签名）。
  - **预期**：综合评分 **≥ `9/10`**（记录测试结果链接与扣分项，若有 SPF/DKIM/DMARC 扣分须排查修复后复测）。
- [ ] **2.5 确认 Hostinger 过渡清理计划**：
  - 确认新中继连续稳定运行 ≥ 7 天且所有客户端发信已切至 `mail.skotor.com` 后，再安排移除 SPF 中的 `include:_spf.mail.hostinger.com` 与旧 DKIM。

---

## 关口 3：5 分钟断网零丢信容错演练（目标：断网发 3 封，恢复后全部自动补投无退信）

> **注意**：请在低峰窗口执行，操作前先确认 VPS 上 `spacey-edge-spooler` 处于 `active` 状态。

1. **模拟树莓派断网（持续 5 分钟）**：
   - 在树莓派执行（二选一，推荐停 `spacey-stalwart` 以避免 SSH 断连；如需同时测试 WireGuard 重连，可在本地局域网 SSH 下停 `wg-quick@wg0`）：
     ```bash
     # 方式 A（安全，不影响局域网 SSH）：
     docker stop spacey-stalwart
     # 方式 B（全链路模拟宽带/隧道中断，仅在局域网 SSH 下执行）：
     # sudo systemctl stop wg-quick@wg0
     ```
2. **断网期间外部连续发送 3 封测试信**：
   - 从 Gmail/QQ 间隔约 1 分钟向 `roki@skotor.com` 连续发送 3 封带编号主题的邮件：
     - `[SpaceY-OS 断网测试 1/3]`
     - `[SpaceY-OS 断网测试 2/3]`
     - `[SpaceY-OS 断网测试 3/3]`
   - 在 VPS 核查队列状态（确认 3 封均已落盘 SQLite，处于 `queued/retrying` 状态，且发件方**未收到退信**）：
     ```bash
     curl -fsS https://ingest.skotor.com:8443/healthz
     journalctl -u spacey-edge-spooler -n 30 --no-pager
     ```
3. **满 5 分钟后恢复树莓派服务**：
   ```bash
   docker start spacey-stalwart
   # 若用了方式 B：sudo systemctl start wg-quick@wg0
   ```
4. **验收补投结果**：
   - [ ] 恢复后观察 Edge Spooler 日志，3 封邮件依次返回 `smtpCode: 250`，最终 `queuedTotal` 归 `0`；
   - [ ] 在 `roki@skotor.com` 收件箱确认 `[1/3]`、`[2/3]`、`[3/3]` **全部到达、无丢失、无重复、外部发件人零退信**。

---

## 关口 4：安全基线、资源护栏与证书续签核查

- [ ] **TCP 25 零监听**：VPS 与树莓派 `ss -tlnp | grep ':25 '` 均无输出。
- [ ] **1C2G VPS 常驻内存 < 250MB**：Caddy + WireGuard + Edge Spooler + HAProxy 合计常驻内存保持在 250MB 以内。
- [ ] **树莓派 5 内存健康**：`spacey-stalwart` RSS 保持在 150–350MB（无 ClamAV）。
- [ ] **凭据零泄漏**：所有 `.env` / 密钥文件权限均为 `600`，Git 仓库中零真实私钥、Token、SMTP 密码。
- [ ] **`mail.skotor.com` 证书自动续签/同步就绪**：VPS 已部署 `spacey-cert-sync.timer`（或树莓派启用原生 ACME DNS-01），确保 `2027-03-21` 到期前自动续签无感知切换。
- [ ] **成本护栏就绪**（选用 AWS SES 时）：AWS Budgets `$5` 月度告警已创建并验证告警邮箱可收信。
