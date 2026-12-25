# SpaceY-OS Web + BFF（T6 / EMAIL-10 & T7 / EMAIL-11）

基于 **Next.js (App Router) + React + TypeScript + Tailwind CSS + Tiptap + DOMPurify + PostgreSQL 16** 构建的多域名自建邮箱管理台、JMAP 统一收件箱与安全读写信客户端，严格落实 `docs/design/ui-ux-spec.md`、`docs/design/design-system-tokens.md`（**Monochrome Noir 极简黑白灰微透雾感大圆角单色系**）与 `docs/design/bff-api-contracts.md`，并为阶段三 **Listmonk** 预留导航入口。

## 核心特性

1. **Monochrome Noir 设计系统与三栏壳层**
   - 雾灰外层画布 + 微透雾感浮层面板 + 左侧窄图标轨（`54px`）+ 带 `1px` 树形引导线的域名/邮箱导航树 + 圆润大圆角组件框。
   - `/settings/appearance` 与 `GET/PATCH /api/settings/appearance` 实现主题模式、主强调色、域名徽章风格、布局（三栏/极简两栏）、布局密度、圆角风格及工作区白标的持久化与 CSS Variables 运行时注入。
2. **管理员鉴权、HttpOnly 会话与 TOTP MFA**
   - `scrypt` 随机盐密码哈希、`HttpOnly; SameSite=Lax; Secure` 会话 Cookie、写操作同源 `Origin/Referer` 校验、连续失败 5 次递增冷却锁定。
   - 完整实现 RFC 6238 TOTP MFA（AES-256-GCM 静态加密密钥、二维码扫码绑定、8 位一次性恢复码），管理员首次登录强制引导绑定。
   - **零凭据泄露**：Stalwart（REST/JMAP）与 VPS Edge Spooler 凭据仅存于服务端环境变量，严禁暴露给浏览器端。
3. **多域名管理与实时 DNS 绿灯巡检（T6）**
   - 支持新增/编辑域名（品牌显示名、品牌圆点色、备注、默认配额、默认签名、发信通道），自动同步创建 Stalwart Domain Principal。
   - 实时解析 MX / SPF / DKIM / DMARC / Custom MAIL FROM，按红/黄/绿三态反馈并给出修复指引；红灯状态强制锁定关闭发信。
4. **多域名邮箱账号 CRUD 与 VPS Edge Spooler 白名单实时联动（T6）**
   - 封装树莓派 Stalwart v0.15 REST Management API（建号、密码重置、配额调整、别名管理、双策略停用 `suspended_archive` / `suspended_reject`、恢复、二次确认永久删除）。
   - 写操作具备**失败补偿回滚**（DB 失败自动清理 Stalwart 孤儿账号）与**边缘降级重试语义**（VPS 暂不可达时标记 `pending` 待同步，提供一键全量对账 `PUT /api/v1/whitelist` 与队列健康总览 `GET /api/v1/queue/stats`）。
5. **Stalwart JMAP 统一收件箱、安全读信、Tiptap 富文本写信与 SSE 实时推送（T7）**
   - **BFF JMAP 聚合与严格鉴权**：封装 `/.well-known/jmap`、`Mailbox/get`、`Email/query`、`Email/get`、`Thread/get`、`Email/set`、`EmailSubmission/set`、`Blob/upload`、`Blob/download` 与 `/jmap/eventsource`；所有读写、发信身份（主邮箱/别名 + 域名 `sendingEnabled`）及附件下载均由 BFF 按 `mailbox_bindings` 严格校验。
   - **安全读信**：服务端与浏览器端双重 **DOMPurify** 清洗 HTML 正文并在**沙箱 `<iframe>`**（无 `allow-scripts` / `allow-same-origin`）内隔离渲染；默认拦截外链跟踪图片并提供「仅本次显示图片」与「始终信任该发件人」持久化白名单；高风险附件扩展名触发二次确认。
   - **Tiptap 富文本写信器**：支持 Markdown 快捷输入、回复自动匹配原 `Delivered-To` 身份（含别名）、手动切换发件身份自动替换域名/账号签名、3 秒防抖自动存草稿、25 MiB 附件上传上限校验与 DNS 红灯发信锁定提示。
   - **效率体验与实时推送**：内置 `Cmd/Ctrl+K` 命令面板、`c / j / k / r / a / f / e / # / u / s / g u / g d / ?` 键盘快捷键（输入框及 Tiptap 聚焦时自动屏蔽）；接入 `/api/mail/events` SSE 推送（含断线指数退避重连与 30s 轮询降级）及移动端底部导航/单栏堆栈适配。
   - **Mock 联调模式**：设置 `STALWART_JMAP_MODE=mock` 即可在无树莓派 Stalwart 实机环境下本地完整体验多域名收件箱、HTML 清洗、外链拦截、发信校验与 SSE 推送。

---

## 目录结构

```text
apps/web/
├── db/migrations/
│   ├── 0001_init.sql                 # PostgreSQL 16 spacey_bff 初始 Schema (T6)
│   └── 0002_t7_mail.sql              # 外链图片信任发件人表 (T7)
├── scripts/
│   ├── migrate.ts                    # 幂等 SQL 迁移执行器
│   └── seed-admin.ts                 # 首个管理员账号安全初始化脚本
├── src/
│   ├── app/
│   │   ├── (auth)/login/             # 登录与 TOTP MFA 绑定/校验页
│   │   ├── (workspace)/              # 鉴权保护后的三栏壳层工作区
│   │   │   ├── mail/                 # T7 统一收件箱、安全读信、Tiptap 写信与独立会话页
│   │   │   ├── admin/overview/       # 系统总览 + Edge Spooler 队列健康 + 全量对账
│   │   │   ├── admin/domains/        # 域名列表、3 步向导、详情与实时 DNS 巡检
│   │   │   ├── admin/mailboxes/      # 邮箱账号 CRUD、别名、配额与双策略停用
│   │   │   ├── admin/audit/          # 安全审计日志
│   │   │   ├── admin/marketing/      # 阶段三 Listmonk 导航预留页
│   │   │   └── settings/             # 主题品牌自定义 & 安全/MFA 管理
│   │   └── api/                      # Next.js BFF Route Handlers（含 /api/mail/* JMAP & SSE）
│   ├── components/                   # Design System、ThemeProvider、三栏壳层、Mail 工作台、SafeHtmlViewer、TiptapComposer
│   └── lib/
│       ├── contracts.ts              # 统一领域契约（对齐 bff-api-contracts.md）
│       ├── api/                      # 浏览器端 BFF 请求与 SSE Hook (use-mail-events)
│       ├── mail/                     # 发件身份匹配与签名替换工具
│       ├── sanitize/                 # DOMPurify 清洗、外链图片拦截与沙箱 srcdoc 生成器
│       ├── shortcuts/                # 键盘快捷键分发与输入框防冲突保护
│       └── server/                   # 服务端专属：db / crypto / totp / auth / dns / stalwart / jmap / spooler / services
├── test/                             # Vitest 单元与集成测试（T6 + T7）
├── Dockerfile                        # 兼容 linux/arm64 (Pi 5) 与 linux/amd64 的多阶段镜像
├── docker-compose.yml                # 树莓派 5 独立编排（接入 spacey_mail_net）
└── .env.example                      # 环境变量模板
```

---

## 本地开发与验证

环境要求：Node.js `>= 20.18`（推荐 `22` / `24`），PostgreSQL 16（仅运行端到端本地调试时需要；单测无需外部数据库）。

```bash
cd apps/web
npm install

# 1. 复制环境变量并填写本地测试配置
cp .env.example .env
# 本地 HTTP 调试请将 COOKIE_SECURE=false

# 2. 执行数据库迁移并初始化首个管理员账号
npm run db:migrate
npm run db:seed-admin

# 3. 启动开发服务器（http://127.0.0.1:3000）
npm run dev
```

### 质量门禁命令

```bash
npm run typecheck   # TypeScript 严格类型检查
npm run lint        # ESLint 检查（零 warning）
npm test            # Vitest 单元与集成测试（TOTP/MFA、DNS 巡检、Stalwart & Spooler 联动/回滚）
npm run build       # Next.js 生产构建校验
```

---

## 树莓派 5（ARM64 / 8GB RAM）部署步骤

前置条件：已完成 T1（WireGuard + VPS Caddy）、T2（树莓派 Stalwart + PostgreSQL 16 `spacey_bff` 数据库）与 T3（VPS Edge Spooler 监听 `10.8.0.1:8086`）。

```bash
cd /opt/spacey-os/apps/web

# 1. 创建并锁定环境变量文件
cp .env.example .env
chmod 600 .env
# 生成 SESSION_SECRET（64 位十六进制）
openssl rand -hex 32
# 编辑 .env：
#   DATABASE_URL=postgresql://spacey_bff:<BFF_DB_PASSWORD>@postgres:5432/spacey_bff
#   STALWART_API_URL=http://stalwart:8080
#   EDGE_SPOOLER_ADMIN_URL=http://10.8.0.1:8086
#   APP_ORIGIN=https://mail.your-domain.com
nano .env

# 2. 执行 PostgreSQL 迁移与首个管理员账号初始化（使用临时本机 127.0.0.1 连接或容器内执行）
DATABASE_URL="postgresql://spacey_bff:<BFF_DB_PASSWORD>@127.0.0.1:5432/spacey_bff" npm ci
DATABASE_URL="postgresql://spacey_bff:<BFF_DB_PASSWORD>@127.0.0.1:5432/spacey_bff" npm run db:migrate
DATABASE_URL="postgresql://spacey_bff:<BFF_DB_PASSWORD>@127.0.0.1:5432/spacey_bff" npm run db:seed-admin

# 3. 构建并启动 ARM64 容器（复用 T2 的 spacey_mail_net，不修改 infra/）
docker compose up -d --build
docker compose ps
curl -s http://127.0.0.1:3000/api/health
```

随后在 VPS Caddy 中将 `mail.<your-domain>` 反向代理至 `http://10.8.0.2:3000`（经 WireGuard 内网隧道），访问 `https://mail.<your-domain>/login` 即可完成首次登录与 TOTP MFA 绑定。
