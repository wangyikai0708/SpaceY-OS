# SpaceY-OS Web + BFF（T6 / EMAIL-10）

基于 **Next.js (App Router) + React + TypeScript + Tailwind CSS + PostgreSQL 16** 构建的多域名自建邮箱管理台与 BFF 服务，严格落实 `docs/design/design-system-tokens.md`（**Monochrome Noir 极简黑白灰微透雾感大圆角单色系**）与 `docs/design/bff-api-contracts.md`，并为阶段二 **T7（统一收件箱与 JMAP 读写信）** 及阶段三 **Listmonk** 预留统一工程骨架、会话体系与导航入口。

## 核心特性

1. **Monochrome Noir 设计系统与三栏壳层**
   - 雾灰外层画布 + 微透雾感浮层面板 + 左侧窄图标轨（`54px`）+ 带 `1px` 树形引导线的域名/邮箱导航树 + 圆润大圆角组件框。
   - `/settings/appearance` 与 `GET/PATCH /api/settings/appearance` 实现主题模式、主强调色、域名徽章风格、布局密度、圆角风格及工作区白标的持久化与 CSS Variables 运行时注入。
2. **管理员鉴权、HttpOnly 会话与 TOTP MFA**
   - `scrypt` 随机盐密码哈希、`HttpOnly; SameSite=Lax; Secure` 会话 Cookie、写操作同源 `Origin/Referer` 校验、连续失败 5 次递增冷却锁定。
   - 完整实现 RFC 6238 TOTP MFA（AES-256-GCM 静态加密密钥、二维码扫码绑定、8 位一次性恢复码），管理员首次登录强制引导绑定。
   - **零凭据泄露**：Stalwart 与 VPS Edge Spooler 凭据仅存于服务端环境变量，严禁暴露给浏览器端。
3. **多域名管理与实时 DNS 绿灯巡检**
   - 支持新增/编辑域名（品牌显示名、品牌圆点色、备注、默认配额、默认签名、发信通道），自动同步创建 Stalwart Domain Principal。
   - 实时解析 MX / SPF / DKIM / DMARC / Custom MAIL FROM，按红/黄/绿三态反馈并给出修复指引；红灯状态强制锁定关闭发信。
4. **多域名邮箱账号 CRUD 与 VPS Edge Spooler 白名单实时联动**
   - 封装树莓派 Stalwart v0.15 REST Management API（建号、密码重置、配额调整、别名管理、双策略停用 `suspended_archive` / `suspended_reject`、恢复、二次确认永久删除）。
   - 写操作具备**失败补偿回滚**（DB 失败自动清理 Stalwart 孤儿账号）与**边缘降级重试语义**（VPS 暂不可达时标记 `pending` 待同步，提供一键全量对账 `PUT /api/v1/whitelist` 与队列健康总览 `GET /api/v1/queue/stats`）。

---

## 目录结构

```text
apps/web/
├── db/migrations/0001_init.sql       # PostgreSQL 16 spacey_bff 初始 Schema
├── scripts/
│   ├── migrate.ts                    # 幂等 SQL 迁移执行器
│   └── seed-admin.ts                 # 首个管理员账号安全初始化脚本
├── src/
│   ├── app/
│   │   ├── (auth)/login/             # 登录与 TOTP MFA 绑定/校验页
│   │   ├── (workspace)/              # 鉴权保护后的三栏壳层工作区
│   │   │   ├── mail/                 # T7 统一收件箱预留骨架
│   │   │   ├── admin/overview/       # 系统总览 + Edge Spooler 队列健康 + 全量对账
│   │   │   ├── admin/domains/        # 域名列表、3 步向导、详情与实时 DNS 巡检
│   │   │   ├── admin/mailboxes/      # 邮箱账号 CRUD、别名、配额与双策略停用
│   │   │   ├── admin/audit/          # 安全审计日志
│   │   │   ├── admin/marketing/      # 阶段三 Listmonk 导航预留页
│   │   │   └── settings/             # 主题品牌自定义 & 安全/MFA 管理
│   │   └── api/                      # Next.js BFF Route Handlers
│   ├── components/                   # Design System 原子组件、ThemeProvider、三栏壳层、DNS 巡检表
│   └── lib/
│       ├── contracts.ts              # 统一领域契约（对齐 bff-api-contracts.md）
│       ├── api/client.ts             # 浏览器端 BFF 请求封装
│       └── server/                   # 服务端专属：db / crypto / totp / auth / dns / stalwart / spooler / services
├── test/                             # Vitest 单元与集成测试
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
