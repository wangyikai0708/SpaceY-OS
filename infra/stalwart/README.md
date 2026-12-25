# SpaceY-OS 树莓派 5 Stalwart Mail Server 部署与验收手册（T2）

本目录提供 **阶段一（T2）** 树莓派 5（ARM64 / 8GB RAM / 256GB SSD）核心邮件引擎 **Stalwart Mail Server** 与 **PostgreSQL 16** 的完整容器化部署编排、安全限流初始配置模板、多域名测试初始化脚本与自动化验收工具。

---

## 一、架构与资源设计要点

| 维度 | 设计说明 |
| :--- | :--- |
| **镜像与架构** | 官方 `stalwartlabs/stalwart:v0.15` + `postgres:16-alpine`，全栈原生 `linux/arm64`（树莓派 5 `aarch64`），固定次版本号避免 `:latest` 跨大版本破坏配置 |
| **存储分工** | Stalwart 默认采用内置 **RocksDB + 本地 SSD Blob**（零额外数据库运维、延迟最低）；**PostgreSQL 16** 通过 `COMPOSE_PROFILES=postgres` **默认随栈启动**，并由 `postgres/init/01-init-databases.sh` 自动创建 `spacey_bff`（阶段二 Next.js BFF）、`listmonk`（阶段三营销引擎）及预留 `stalwart` 三个隔离数据库与最小权限角色。若 MVP 初期只想跑单容器 Stalwart，在 `.env` 将 `COMPOSE_PROFILES=` 留空即可 |
| **端口与隔离** | **绝不开放公网 TCP 25**；内部 SMTP `2525` 与 HTTP/JMAP/REST Management API `8080` 仅绑定 `127.0.0.1`、WireGuard `10.8.0.2` 及 Docker 内部网络 `spacey_mail_net`；预留 IMAPS `993` / SMTPS `465` 于 `docker-compose.mail-clients.yml`（默认不启） |
| **内存与反垃圾** | 保留 Stalwart 原生轻量反垃圾与 Sieve 投递管线，**明确禁用重型 ClamAV**；容器硬内存上限 `512m`，Stalwart 常驻 RSS 稳控在 **150–350 MB** |
| **发信限流防护** | 内置单用户（`<= 50/1h`、`<= 200/1d`）与单域名（`<= 150/1h`、`<= 600/1d`）双层限流策略，防止账号被盗刷爆 AWS SES / Resend 额度 |
| **重启竞态防护** | `deploy-stalwart.sh` 自动写入 `net.ipv4.ip_nonlocal_bind=1` 与 `docker.service` 对 `wg-quick@wg0.service` 的启动顺序依赖，防止树莓派冷启动时因 `10.8.0.2` 尚未就绪导致端口绑定失败 |

---

## 二、目录结构

```text
infra/stalwart/
├── README.md                          # 本文档：部署、初始化与验证手册
├── .gitignore                         # 忽略 .env、secrets/ 与本地临时配置
├── .env.example                       # 环境变量模板（严禁提交真实密码）
├── docker-compose.yml                 # Stalwart + PostgreSQL 16（profile 可开关）ARM64 编排
├── docker-compose.mail-clients.yml    # 可选叠加编排：开放 WireGuard 侧 IMAPS 993 / SMTPS 465
├── templates/
│   └── config.toml.tmpl               # Stalwart 初始配置模板（2525/8080、RocksDB、限流、无 ClamAV）
├── postgres/
│   └── init/
│       └── 01-init-databases.sh       # 首次启动自动创建 spacey_bff / listmonk / stalwart 隔离库
└── scripts/
    ├── lib.sh                         # 日志、安全 .env 加载、模板渲染与 POSIX 文件系统校验库
    ├── prepare-ssd.sh                 # 树莓派 NVMe SSD 只读巡检 & 安全格式化 ext4 挂载脚本
    ├── gen-secrets.sh                 # 强随机密码 + SHA-512 管理员哈希生成脚本（chmod 600）
    ├── deploy-stalwart.sh             # 幂等渲染配置、启动栈与就绪检查脚本（支持 --render-only）
    ├── bootstrap-demo.sh              # 通过 REST API 幂等创建 >=2 个多域名测试域与邮箱
    └── verify-stalwart.sh             # 端口暴露、内存、SMTP 2525、REST API 与 JMAP 自动化验收脚本
```

---

## 三、部署前准备（NVMe SSD 文件系统检查）

> **重要提醒（承接 T1 实机巡检）**：Stalwart RocksDB 与 PostgreSQL 均依赖 Linux 权限与 POSIX 文件锁，**不能直接运行在 `exfat` / `vfat` / `ntfs` 分区上**（否则会启动失败或损坏数据）。

1. 在树莓派 5 上先执行只读巡检，确认 NVMe SSD 分区状态：

```bash
sudo bash infra/stalwart/scripts/prepare-ssd.sh --inspect
```

2. 若发现目标空盘（例如 `/dev/nvme0n1p1`）当前为 `exfat` 且**已确认盘内无需要保留的数据**，可执行一次性格式化为 `ext4` 并配置 `noatime,commit=5,barrier=1,data=ordered,nofail` 持久化挂载到 `/mnt/spacey-ssd`：

```bash
sudo bash infra/stalwart/scripts/prepare-ssd.sh \
  --format-device /dev/nvme0n1p1 \
  --mount-point /mnt/spacey-ssd \
  --yes-i-know-this-erases-data
```

---

## 四、逐步部署步骤

### 步骤 1：生成强随机密钥并配置 `.env`

```bash
cd /opt/spacey-os   # 或你的 SpaceY-OS 检出目录

# 1. 生成强随机密码与 Stalwart SHA-512 管理员哈希（全部自动 chmod 600，位于 secrets/）
bash infra/stalwart/scripts/gen-secrets.sh

# 2. 创建受保护的环境变量文件
cp infra/stalwart/.env.example infra/stalwart/.env
chmod 600 infra/stalwart/.env
```

编辑 `infra/stalwart/.env`：
- 将 `infra/stalwart/secrets/stalwart.secrets.env` 中生成的全部密钥/哈希填入对应变量；
- 将 `STALWART_HOSTNAME` 设为你的主邮件主机名（如 `mail.skotor.com`）；
- 按需调整 `DEMO_DOMAIN_1` / `DEMO_DOMAIN_2`（用于测试多域名建号，例如 `skotor.com` 与 `demo-brand.example.com`）；
- 若暂不需要 PostgreSQL 16，可将 `COMPOSE_PROFILES=` 留空（推荐保持默认 `COMPOSE_PROFILES=postgres` 以提前兼容阶段二 BFF 与阶段三 Listmonk）。

### 步骤 2：干跑渲染校验（可选但推荐）

```bash
bash infra/stalwart/scripts/deploy-stalwart.sh \
  --render-only /tmp/stalwart-config.preview.toml
# 检查渲染内容无误后删除临时预览文件
rm -f /tmp/stalwart-config.preview.toml
```

### 步骤 3：部署并启动 Stalwart + PostgreSQL 16

```bash
sudo bash infra/stalwart/scripts/deploy-stalwart.sh
```

脚本会自动完成：
1. ARM64 架构检查、Docker Compose 校验与 POSIX 文件系统防呆校验；
2. 写入 `net.ipv4.ip_nonlocal_bind=1` 与 `docker.service` 对 `wg-quick@wg0.service` 的启动顺序；
3. 渲染 `chmod 600` 的 `/mnt/spacey-ssd/stalwart/etc/config.toml`（已有配置不会无故覆盖，需覆盖请加 `--force-config`）；
4. 拉取官方 ARM64 镜像并启动 `spacey-stalwart`（及 `spacey-postgres`），等待 HTTP `8080` 就绪。

---

## 五、初始化管理员、创建 ≥2 个多域名测试邮箱与验证清单

### 1. 首次访问管理员控制台（安全方式）

Stalwart HTTP `8080` 仅绑定 `127.0.0.1` 与 WireGuard `10.8.0.2`，未向公网或局域网裸奔。可在本地电脑通过 SSH 端口转发安全打开 Web 管理后台：

```bash
ssh -N -L 18080:127.0.0.1:8080 shumeipai-spaceyos
# 然后在浏览器访问 http://127.0.0.1:18080
# 使用 .env 中的 STALWART_ADMIN_USER（默认 admin）与 STALWART_ADMIN_PASSWORD 登录
```

### 2. 一键初始化 ≥2 个测试域名与多域名邮箱

```bash
# 先干跑查看脱敏后的 API 调用（可选）
bash infra/stalwart/scripts/bootstrap-demo.sh --dry-run

# 实际通过 REST Management API 幂等创建 2 个测试域名与 2 个多域名测试邮箱
bash infra/stalwart/scripts/bootstrap-demo.sh
```

若需要手工执行 `curl` 命令通过 REST Management API 创建域名与邮箱，可参考以下标准命令清单（在树莓派本机执行）：

```bash
# 加载管理员凭据（仅在当前终端生效）
set -a && source infra/stalwart/.env && set +a

# 1) 创建测试域名 1 与域名 2
curl -fsS -u "${STALWART_ADMIN_USER}:${STALWART_ADMIN_PASSWORD}" \
  -X POST "http://127.0.0.1:8080/api/principal" \
  -H "Content-Type: application/json" \
  -d '{"type":"domain","name":"brand-a.example.com","description":"Test Domain A"}'

curl -fsS -u "${STALWART_ADMIN_USER}:${STALWART_ADMIN_PASSWORD}" \
  -X POST "http://127.0.0.1:8080/api/principal" \
  -H "Content-Type: application/json" \
  -d '{"type":"domain","name":"brand-b.example.com","description":"Test Domain B"}'

# 2) 在两个不同域名下分别创建测试邮箱账号（配额 1 GiB，赋予 user 角色）
curl -fsS -u "${STALWART_ADMIN_USER}:${STALWART_ADMIN_PASSWORD}" \
  -X POST "http://127.0.0.1:8080/api/principal" \
  -H "Content-Type: application/json" \
  -d "{\"type\":\"individual\",\"name\":\"ops@brand-a.example.com\",\"description\":\"Ops A\",\"emails\":[\"ops@brand-a.example.com\"],\"roles\":[\"user\"],\"secrets\":[\"${DEMO_MAILBOX_PASSWORD}\"],\"quota\":1073741824}"

curl -fsS -u "${STALWART_ADMIN_USER}:${STALWART_ADMIN_PASSWORD}" \
  -X POST "http://127.0.0.1:8080/api/principal" \
  -H "Content-Type: application/json" \
  -d "{\"type\":\"individual\",\"name\":\"hello@brand-b.example.com\",\"description\":\"Hello B\",\"emails\":[\"hello@brand-b.example.com\"],\"roles\":[\"user\"],\"secrets\":[\"${DEMO_MAILBOX_PASSWORD}\"],\"quota\":1073741824}"
```

### 3. 全项自动化验收脚本

```bash
sudo bash infra/stalwart/scripts/verify-stalwart.sh
```

期望结果：`FAIL=0`，全部关键项输出 `[PASS]`。

### 4. 手工逐项验证命令清单（供排查或留档）

#### A. REST Management API 可用性验证

```bash
# 列出当前所有域名与邮箱账号
curl -fsS -u "${STALWART_ADMIN_USER}:${STALWART_ADMIN_PASSWORD}" \
  "http://127.0.0.1:8080/api/principal?limit=20"
```

#### B. JMAP Discovery 与 `Mailbox/get` 验证（验证阶段二 BFF 对接能力）

```bash
# 1) 获取 JMAP Session 与账号 ID（/.well-known/jmap 返回 307 重定向至 /jmap/session，需加 -L）
curl -fsSL -u "ops@brand-a.example.com:${DEMO_MAILBOX_PASSWORD}" \
  "http://127.0.0.1:8080/.well-known/jmap"

# 2) 将上一步返回的 primaryAccounts["urn:ietf:params:jmap:mail"] 替换 <ACCOUNT_ID> 后查询文件夹
curl -fsS -u "ops@brand-a.example.com:${DEMO_MAILBOX_PASSWORD}" \
  -X POST "http://127.0.0.1:8080/jmap/" \
  -H "Content-Type: application/json" \
  -d '{
    "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
    "methodCalls": [["Mailbox/get", {"accountId": "<ACCOUNT_ID>"}, "c1"]]
  }'
```

#### C. 内部 SMTP `2525` 入站管线验证（含 WireGuard 侧连通性）

```bash
# 树莓派本机测试内部 SMTP 2525 握手
printf 'EHLO test.local\r\nQUIT\r\n' | nc -w 5 127.0.0.1 2525

# 从 1C2G 公网 VPS（经 WireGuard 10.8.0.1 -> 10.8.0.2）测试 T3 Edge Spooler 投递链路
printf 'EHLO spooler.vps.local\r\nQUIT\r\n' | nc -w 5 10.8.0.2 2525
```

期望结果：返回 `220 <STALWART_HOSTNAME> Stalwart ESMTP at your service` 与 `250-SIZE 26214400` 等能力行。

#### D. 端口暴露与内存占用审计

```bash
# 1) 确认无 TCP 25 监听，且 2525/8080 仅绑定 127.0.0.1 与 10.8.0.2
ss -tlnp | grep -E ':(25|2525|8080|5432)\b'

# 2) 确认 Stalwart 常驻内存在 150-350MB 级别且无 ClamAV
docker stats --no-stream spacey-stalwart spacey-postgres

# 3) 验证 PostgreSQL 隔离业务库已创建成功
docker exec spacey-postgres psql -U "${POSTGRES_USER}" -d postgres -c '\l'
```

---

## 六、可选：后续启用外部邮件客户端（IMAPS 993 / SMTPS 465）

阶段一默认通过 Web/JMAP 与内部 SMTP `2525` 运行。若未来需要使用 Apple Mail / Thunderbird / 手机原生邮箱客户端：

1. 在 `/mnt/spacey-ssd/stalwart/etc/config.toml` 中配置有效 TLS 证书，并取消 `[server.listener."submissions"]`（465）与 `[server.listener."imaps"]`（993）注释；
2. 在树莓派 UFW 新增仅允许来自 `wg0` `10.8.0.1` 的 `993/tcp` 与 `465/tcp` 放行规则；
3. 使用叠加编排重启容器：

```bash
sudo bash infra/stalwart/scripts/deploy-stalwart.sh --with-mail-clients
```

---

## 七、下一步衔接

- **数据异地加密备份**：请继续按 [infra/backup/README.md](../backup/README.md) 配置 Cloudflare R2 + `restic` 每日自动备份与季度恢复演练。
- **T3（EMAIL-4）**：VPS Edge Spooler 将直接通过 WireGuard 投递至本机 `10.8.0.2:2525`。
- **T4（EMAIL-5）**：配置 Resend（MVP 过渡）与 AWS SES（正式主力）出站中继时，只需在 `config.toml`（或 Stalwart Web Admin）启用 `[queue.route."relay-daily"]` 并将 `[queue.outbound].next-hop` 的 `else` 改为 `"'relay-daily'"`。
