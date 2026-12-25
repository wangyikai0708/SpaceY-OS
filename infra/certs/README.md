# `mail.skotor.com` TLS 证书续签与同步方案（T4 / EMAIL-5）

## 背景

在 EMAIL-9 实机上线后，邮件客户端加密通道架构为：

```text
邮件客户端 (IMAPS 993 / SMTPS 465 / Submission 587)
  --> VPS 179.253.247.151 HAProxy L4 透传
  --> WireGuard 隧道 (10.8.0.1 -> 10.8.0.2)
  --> 树莓派 5 Stalwart（TLS 终结，持有 mail.skotor.com Let's Encrypt 证书）
```

当前线上 `mail.skotor.com` Let's Encrypt 证书有效期至 **`2027-03-21`**。由于 HAProxy 采用 L4 透传、TLS 终结位于树莓派 Stalwart，而公网 HTTP-01 自动续签由 VPS 侧的 Caddy 完成，必须建立可靠的自动续签/同步闭环，避免证书到期导致客户端收发中断。

---

## 方案对比与推荐

| 维度 | 方案 A：VPS Caddy 自动续签 → WireGuard 定时同步（**推荐**） | 方案 B：树莓派 Stalwart 原生 ACME DNS-01（Cloudflare） |
| :--- | :--- | :--- |
| **额外密钥暴露面** | 无需在树莓派存放 Cloudflare API Token，仅需一条内网只推证书目录的 SSH 密钥 | 需在树莓派注入 Cloudflare `Zone DNS: Edit` Token |
| **VPS 内存影响** | 零常驻进程（systemd timer 每周运行 < 2 秒即退出），不增加 1C2G 内存占用 | 零 VPS 依赖 |
| **适用范围** | 适合单主机名 `mail.skotor.com`（所有多域名客户端统一连接 `mail.skotor.com`） | 适合未来为每个品牌域名分别提供 `mail.<brand>.com` 多 SNI 证书 |
| **运维复杂度** | 极低，直接复用已运行的 VPS Caddy 续签机制 | 需在 Stalwart 配置 ACME 并观察 DNS-01 传播延迟 |

**阶段一推荐先启用方案 A**；未来如需给每个客户/品牌域名签发独立 `mail.<domain>` 证书，可平滑切换至方案 B（模板见 `templates/stalwart-acme-cloudflare.toml.tmpl`）。

---

## 方案 A 实机安装步骤（VPS 侧，幂等）

1. **在 VPS 生成同步专用 SSH 密钥（无口令，权限 `600`）**：
   ```bash
   sudo mkdir -p /etc/spacey && sudo chmod 700 /etc/spacey
   sudo ssh-keygen -t ed25519 -f /etc/spacey/id_ed25519_cert_sync -N "" -C "spacey-cert-sync@vps"
   sudo chmod 600 /etc/spacey/id_ed25519_cert_sync
   sudo cat /etc/spacey/id_ed25519_cert_sync.pub
   ```
   将公钥追加至树莓派 `kkbox` 用户的 `~/.ssh/authorized_keys`（建议加 `from="10.8.0.1"` 来源限制，确保仅允许经 WireGuard 内网连接）。

2. **确保树莓派 `kkbox` 对证书目录与容器重启具备最小权限**：
   - `/mnt/spacey-ssd/stalwart/etc/certs` 属主为 `kkbox`（权限 `700`，内部 `.crt`/`.key` 为 `600`）。
   - `kkbox` 已在 `docker` 组（可重启 `spacey-stalwart`）。

3. **准备环境文件并做只读巡检**：
   ```bash
   sudo cp /opt/spacey-os/infra/certs/.env.example /etc/spacey/cert-sync.env
   sudo chmod 600 /etc/spacey/cert-sync.env
   # 核对 CADDY_CERT_FILE / PI5_CERT_FILE 路径后，先做一次只读巡检：
   sudo bash /opt/spacey-os/infra/certs/scripts/sync-mail-cert.sh \
     --env-file /etc/spacey/cert-sync.env --check-only
   ```

4. **安装并启用 systemd 定时任务（每周一、周四 04:15 自动巡检与同步）**：
   ```bash
   sudo cp /opt/spacey-os/infra/certs/templates/spacey-cert-sync.service.tmpl /etc/systemd/system/spacey-cert-sync.service
   sudo cp /opt/spacey-os/infra/certs/templates/spacey-cert-sync.timer.tmpl /etc/systemd/system/spacey-cert-sync.timer
   sudo systemctl daemon-reload
   sudo systemctl enable --now spacey-cert-sync.timer
   sudo systemctl list-timers spacey-cert-sync.timer
   ```

5. **日常巡检命令（任意联网机器可执行，只读）**：
   ```bash
   bash infra/certs/scripts/sync-mail-cert.sh --env-file infra/certs/.env.example --check-only --ports 993,465,587
   ```
   当证书剩余有效期 ≤ `21` 天时输出 `WARNING`，≤ `10` 天时返回非零退出码并触发可选 Webhook 告警。
