# SpaceY-OS VPS Edge Spooler（T3 / EMAIL-4）

部署在 **1C2G 公网 VPS** 上的超轻量 HTTP-to-SMTP 持久化入站缓冲桥，衔接 **Cloudflare Email Worker** 与 **树莓派 5 Stalwart 内部 SMTP（`10.8.0.2:2525`）**，在不开放公网 TCP 25 端口的前提下实现家庭宽带断网/树莓派重启期间 **零丢信**。

## 核心特性

- **极低内存与零运行时第三方依赖**：基于 Node.js 24 原生模块（`node:http`、`node:sqlite`、`node:net`/`node:tls`、`node:crypto`），无 `node-gyp` 原生编译问题，x86_64 与 ARM64 通用，常驻 RSS 内存 `< 50 MB`（容器硬上限 `128m`）。
- **防伪造与防重放（HMAC-SHA256 v1）**：校验签名（支持主/旧双密钥零停机轮换）、时间戳窗口（默认 `±300s`）及 SQLite 持久化 Nonce 去重（重启后仍防重放）。
- **流式落盘 + SQLite WAL 持久化队列**：支持最大 **25 MiB** 原始 RFC 822 邮件流式落盘 `fsync` 后原子入库并立即返回 `200 OK`，避免大附件打爆 1C2G VPS 内存；异常退出重启后自动恢复中断中的 `delivering` 任务并清理孤立 `.tmp` 文件。
- **指数退避重试 + 断网恢复自动清空**：通过 WireGuard 投递至 `10.8.0.2:2525`（完整实现 RFC 5321 流式 `DATA` 点填充与空发件人 `<>` 退信支持）；遇到网络不可达或 SMTP `4xx` 按 `30s → 2m → 10m → 30m` 退避，最长保留 **72 小时**；树莓派恢复连通后一旦首封成功即自动提前唤醒队列中其余积压邮件；遇到 SMTP `5xx` 永久拒收则转入 `dead` 队列供审计。
- **收件人白名单缓存与 BFF 实时同步**：支持精确匹配与 RFC 5233 子地址（`user+tag@domain.com`），区分 `active` / `suspended_archive` / `suspended_reject`（与阶段二 BFF 契约对齐），支持全量/增量 REST API 与可选自动同步至 Cloudflare KV。
- **队列积压告警**：当最老未投递邮件滞留超过 **15 分钟（900s）** 时触发可配置 Webhook 告警（支持 HMAC 签名、30 分钟冷却防刷屏及恢复 `resolved` 通知）。

---

## 接口契约（供 Cloudflare Worker 与阶段二 Next.js BFF 对接）

### 1. 入站接收接口（默认监听 `127.0.0.1:8085`，由 Caddy 反代）

#### 1.1 HMAC-SHA256 v1 签名规范

请求需携带以下 HTTP 头：

| Header | 说明 |
| :--- | :--- |
| `X-SpaceY-Version` | 固定为 `v1` |
| `X-SpaceY-Timestamp` | Unix 秒级时间戳（允许偏差 `±HMAC_MAX_SKEW_SECONDS`，默认 `300s`） |
| `X-SpaceY-Nonce` | 每次请求唯一随机串（16–64 位 `[A-Za-z0-9_-]`） |
| `X-SpaceY-Envelope-From` | 规范化小写发件人地址（退信允许空字符串 `""`） |
| `X-SpaceY-Envelope-To` | 规范化小写收件人地址（非空） |
| `X-SpaceY-Raw-Size` | 声明的原始字节数（非负整数） |
| `X-SpaceY-Body-SHA256` | 请求体小写 64 位 SHA-256 十六进制串；`POST /ingest` 允许传 `UNSIGNED-PAYLOAD` 以满足 CF Worker 10ms CPU 预算下的 25 MiB 零缓冲流式传输 |
| `X-SpaceY-Signature` | `hex(HMAC-SHA256(EDGE_HMAC_SECRET, canonicalString))` |

`canonicalString` 由以下 9 行以 LF（`\n`）拼接：

```text
v1
<METHOD_UPPER>
<PATHNAME>
<TIMESTAMP>
<NONCE>
<ENVELOPE_FROM>
<ENVELOPE_TO>
<RAW_SIZE>
<BODY_SHA256>
```

#### 1.2 端点列表

| 方法 | 路径 | 用途 | 关键响应 |
| :---: | :--- | :--- | :--- |
| `GET` | `/healthz` | 边缘健康探针（无需鉴权） | `200` `{ status, sqlite, queuedTotal, oldestPendingAgeSeconds, backlogAlertActive, uptimeSeconds }` |
| `POST` | `/ingest/check` | Worker 边缘白名单预检（需签名且必须带真实 `Body-SHA256`） | `200` `{ allowed: true, matchedRecipient, status }`；未命中 `404` `{ allowed: false, error: { code: "RECIPIENT_UNKNOWN", smtpCode: "550 5.1.1 User unknown" } }` |
| `POST` | `/ingest` | 流式接收原始 RFC 822 邮件（`Content-Type: message/rfc822`） | `200` `{ ok: true, id, envelopeFrom, envelopeTo, sizeBytes, sha256, queuedAt, expiresAt }`；鉴权/重放失败 `401`；未知收件人 `404`；超 25 MiB `413`；限流 `429` |

---

### 2. 管理、白名单同步与监控 API（默认监听 WireGuard `10.8.0.1:8086`）

所有 `/api/v1/*` 接口必须携带请求头 `Authorization: Bearer <ADMIN_API_TOKEN>`，且**绝不经公网 Caddy 暴露**。

| 方法 | 路径 | 用途（面向 T6 Next.js BFF） | 请求/响应摘要 |
| :---: | :--- | :--- | :--- |
| `GET` | `/api/v1/whitelist` | 查询当前全部白名单与版本号 | `200` `{ data: { version, count, recipients: [{ address, domain, status, updatedAt }] } }` |
| `PUT` | `/api/v1/whitelist` | 全量原子替换白名单（定时对账用） | Body: `{ recipients: ["hi@skotor.com", { address: "old@skotor.com", status: "suspended_archive" }] }` |
| `POST` | `/api/v1/whitelist/entries` | 增量新增/更新（建号、加别名、恢复账号、标记停用策略） | Body: `{ entries: [{ address, status?: "active" \| "suspended_archive" \| "suspended_reject" }] }` |
| `DELETE` | `/api/v1/whitelist/entries` | 批量删除白名单地址（永久删号/拒收停用） | Body: `{ addresses: ["bye@skotor.com"] }` |
| `DELETE` | `/api/v1/whitelist/entries/:address` | 删除单个白名单地址 | `200` `{ data: { version, deleted, kvSync } }` |
| `GET` | `/api/v1/queue/stats` | 查询队列深度、最老积压时长、告警状态与内存占用 | `200` `{ data: { pendingCount, retryCount, deliveringCount, deadCount, deliveredTotal, oldestPendingAgeSeconds, backlogAlertActive, memoryRssBytes, ... } }` |
| `GET` | `/api/v1/queue/messages` | 查询队列消息（`?status=pending\|retry\|dead\|delivered&limit=50`） | `200` `{ data: { messages: [...] } }` |
| `POST` | `/api/v1/queue/flush` | 立即唤醒全部 `retry` 积压邮件重投 | `200` `{ data: { expedited } }` |
| `POST` | `/api/v1/queue/messages/:id/retry` | 将单条 `dead` / `retry` 邮件重新入队 | `200` `{ data: { message } }` |
| `DELETE` | `/api/v1/queue/messages/:id` | 清理单条 `dead` 死信及其磁盘文件 | `200` `{ data: { deleted: true } }` |

---

### 3. 队列积压 Webhook 告警载荷

当队列最老消息积压超过 `ALERT_BACKLOG_THRESHOLD_SECONDS`（默认 `900s` = 15 分钟）时触发 `POST $ALERT_WEBHOOK_URL`（若设置 `ALERT_WEBHOOK_SECRET`，附加 `X-SpaceY-Alert-Signature: sha256=<hex>`）：

```json
{
  "event": "spooler.backlog.firing",
  "severity": "warning",
  "service": "spacey-edge-spooler",
  "timestamp": "2026-12-22T06:00:00.000Z",
  "oldestPendingAgeSeconds": 945,
  "thresholdSeconds": 900,
  "pendingCount": 0,
  "retryCount": 3,
  "deliveringCount": 0,
  "deadCount": 0,
  "message": "SpaceY Edge Spooler 队列积压告警：最老待投递邮件已滞留 945s..."
}
```

队列清空后自动发送 `event: "spooler.backlog.resolved"`。

---

## 本地构建与测试

要求：Node.js `>= 24.0.0`。

```bash
cd services/edge-spooler
npm install
npm run typecheck
npm test
npm run build
```

---

## VPS 部署步骤（1C2G VPS / 与现有服务零冲突）

### 方式 A：Docker Compose 部署（推荐，支持 x86_64 与 ARM64）

```bash
cd /opt/spacey-os/services/edge-spooler
cp .env.example .env
chmod 600 .env

# 生成随机密钥并填入 .env：
#   EDGE_HMAC_SECRET（需与 Cloudflare Worker 一致）
#   ADMIN_API_TOKEN（供树莓派 BFF 调用）
openssl rand -hex 32
openssl rand -hex 32
nano .env

# 启动容器（限制 128MB 内存，仅绑定 127.0.0.1:8085 与 10.8.0.1:8086）
docker compose up -d --build
docker compose ps
```

### 方式 B：原生 systemd 部署（省去 Docker 守护进程内存）

```bash
cd /opt/spacey-os/services/edge-spooler
npm install && npm run build

sudo useradd --system --no-create-home --shell /usr/sbin/nologin spacey-spooler || true
sudo mkdir -p /var/lib/spacey-edge-spooler /etc/spacey
sudo chown spacey-spooler:spacey-spooler /var/lib/spacey-edge-spooler
sudo chmod 700 /var/lib/spacey-edge-spooler

sudo cp .env.example /etc/spacey/edge-spooler.env
sudo chown root:spacey-spooler /etc/spacey/edge-spooler.env
sudo chmod 640 /etc/spacey/edge-spooler.env
# 编辑 /etc/spacey/edge-spooler.env，将 ADMIN_HOST 设为 10.8.0.1、SPOOL_DATA_DIR 设为 /var/lib/spacey-edge-spooler
sudo nano /etc/spacey/edge-spooler.env

sudo cp deploy/spacey-edge-spooler.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now spacey-edge-spooler
```

### 配置 VPS Caddy 反代与 WireGuard 防火墙

1. 参考 `deploy/Caddyfile.edge-spooler.snippet` 检查 `/etc/caddy/Caddyfile` 中 `ingest.skotor.com` 的配置（与 T1 已部署的 `8443` 端口完全兼容），执行 `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`。
2. 确认 VPS `nftables` / UFW 已允许来自 WireGuard 树莓派（`10.8.0.2`）访问 `10.8.0.1:8086`（T1 已放行 `iifname "wg0" ip saddr 10.8.0.2 accept`），且**禁止公网访问 `8085` / `8086`**。
3. 验证健康与白名单接口：

```bash
# 本地健康检查
curl -s http://127.0.0.1:8085/healthz

# 公网 HTTPS 健康检查（8443 共存端口）
curl -s https://ingest.skotor.com:8443/healthz

# 经 WireGuard（在树莓派上）同步一个测试白名单收件人
curl -s -X POST http://10.8.0.1:8086/api/v1/whitelist/entries \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"entries":[{"address":"hi@skotor.com","status":"active"}]}'
```
