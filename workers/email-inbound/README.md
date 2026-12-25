# SpaceY-OS Cloudflare Email Worker（T3 / EMAIL-4）

部署在 Cloudflare Email Routing 边缘节点的极简入站邮件转发 Worker，负责将所有配置了 Catch-All（`*`）的自有域名入站邮件，经边缘白名单过滤与 HMAC-SHA256 签名后，**零缓冲流式 HTTPS POST** 至 VPS Edge Spooler。

## 设计约束与特性

1. **严格满足 Cloudflare Worker 免费版 10ms CPU 限制**：
   - 不做任何 MIME 解析或邮件正文读取/哈希。
   - 仅检查信封 `message.from` / `message.to` / `message.rawSize`，并将原始 `ReadableStream`（`message.raw`，最大支持 **25 MiB**）直接流式传入 `fetch` 请求体。
2. **边缘拒收（防垃圾邮件与退信风暴）**：
   - 非法或已停用（`suspended_reject`）收件人直接在边缘调用 `message.setReject("550 5.1.1 User unknown")`，不占用家庭宽带也不产生退信风暴。
   - 超过 25 MiB 的邮件在边缘调用 `message.setReject("552 5.3.4 Message size exceeds fixed maximum message size")`。
   - 支持 RFC 5233 子地址规范化（如 `hi+github@skotor.com` 自动匹配白名单中的 `hi@skotor.com`）。
3. **三模式白名单校验（`WHITELIST_MODE`）**：
   - `auto`（默认）：若绑定了 Cloudflare KV（`RECIPIENT_WHITELIST_KV`）或配置了 `ALLOWED_RECIPIENTS`，在边缘本地直接校验（零额外 RTT，`< 1ms` CPU）；若均未配置，则自动向 VPS Edge Spooler 发送 ~100 字节的签名预检请求 `POST /ingest/check`，确认收件人合法后再流式上传邮件正文。
   - `local`：仅查 KV 与 `ALLOWED_RECIPIENTS`。
   - `remote`：始终走 VPS `/ingest/check` 预检（适合阶段一 MVP 不创建 KV、由 BFF 单点同步 VPS 白名单的场景）。
4. **防误退信容错**：
   - 若 VPS 短暂不可达或返回 `401` / `429` / `5xx`，Worker **绝不调用 `setReject("550")`**，而是抛出异常触发 Cloudflare Email Routing 对发件服务器返回 `4xx` 临时延迟重试。

---

## 环境变量与机密说明

| 变量名 | 来源 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `EDGE_INGEST_URL` | `wrangler.toml [vars]` | 是 | — | VPS Edge Spooler 入站完整 URL，如 `https://ingest.skotor.com:8443/ingest` |
| `EDGE_HMAC_SECRET` | `wrangler secret put` | 是 | — | 与 VPS Edge Spooler 共享的 64 位十六进制 HMAC-SHA256 密钥（**严禁写入 `wrangler.toml` 或提交至 Git**） |
| `WHITELIST_MODE` | `wrangler.toml [vars]` | 否 | `auto` | `auto` \| `local` \| `remote` |
| `ALLOW_SUBADDRESSING` | `wrangler.toml [vars]` | 否 | `true` | 是否允许 `+tag` 子地址匹配 |
| `MAX_MESSAGE_BYTES` | `wrangler.toml [vars]` | 否 | `26214400` | 单封邮件大小上限（25 MiB） |
| `ALLOWED_RECIPIENTS` | `wrangler.toml [vars]` | 否 | `""` | MVP 阶段可选静态收件人逗号分隔列表 |
| `RECIPIENT_WHITELIST_KV` | `wrangler.toml [[kv_namespaces]]` | 否 | — | 可选 Cloudflare KV 绑定，Key 格式为 `rcpt:<lowercase_email>` |

---

## 本地校验与测试

```bash
cd workers/email-inbound
npm install
npm run typecheck
npm test
```

---

## 部署到 Cloudflare 步骤

### 1. 修改 `wrangler.toml` 中的入口 URL

将 `EDGE_INGEST_URL` 更新为你的实际 VPS Caddy 入站地址（注意与 T1 实机端口一致，如 `https://ingest.skotor.com:8443/ingest`；若已通过 Cloudflare Origin Rules 映射 443，则可写 `https://ingest.skotor.com/ingest`）。

### 2. （可选）创建并绑定白名单 KV 命名空间

如果希望边缘零 RTT 拒收且无需回源 `/ingest/check`：

```bash
cd workers/email-inbound
npx wrangler login
npx wrangler kv namespace create RECIPIENT_WHITELIST_KV
```

将返回的 `id` 填入 `wrangler.toml` 中取消注释的 `[[kv_namespaces]]` 块，并在 VPS Edge Spooler 的 `.env` 中配置 `CF_ACCOUNT_ID`、`CF_KV_NAMESPACE_ID`、`CF_API_TOKEN`（权限仅需 `Account -> Workers KV Storage -> Edit`），之后 BFF 每次增删邮箱都会自动同步到 KV。

### 3. 注入 HMAC 共享机密并发布 Worker

```bash
# 输入与 VPS Edge Spooler .env 中完全一致的 EDGE_HMAC_SECRET
npx wrangler secret put EDGE_HMAC_SECRET

# 发布 Worker
npx wrangler deploy
```

### 4. 在 Cloudflare 控制台绑定多域名 Catch-All 路由

对每一个接入 SpaceY-OS 的自有域名（如 `skotor.com` 及后续新增品牌域名）：

1. 进入 Cloudflare Dashboard → 对应域名 → **Email → Email Routing**，按引导开启 Email Routing（自动添加 Cloudflare MX 与 SPF 记录）。
2. 进入 **Routing rules → Catch-all address**：
   - 状态设为 **Enabled**
   - Action 选择 **Send to a Worker**
   - Destination 选择 **`spacey-email-inbound`**
3. 保存即可生效。后续在该域名下新增/删除任何邮箱账号，**无需再修改 Cloudflare Email Routing 配置**。
