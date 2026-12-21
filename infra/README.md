# SpaceY-OS 基础设施初始化与 WireGuard 隧道部署手册（T1）

本目录提供 **阶段一（T1）** 所需的全套可复用、幂等脚本、配置模板与验收工具，用于在 **1C2G 公网 VPS（`179.253.247.151`，TCP 25 双向封锁）** 与 **树莓派 5（ARM64 / 8GB RAM / 256GB SSD，家庭内网）** 之间建立安全、稳定、可自动恢复的三层 WireGuard 内网隧道，并预置 Caddy 自动 HTTPS 反向代理骨架。

---

## 一、网络拓扑与地址规划

| 节点 | 角色 | 公网/局域网地址 | WireGuard 内网 IP | 开放端口与职责 |
| :--- | :--- | :--- | :---: | :--- |
| **1C2G 公网 VPS** | WireGuard Hub + Caddy 公网入口 | `179.253.247.151` | `10.8.0.1/24` | `80/tcp`、`443/tcp+udp`（Caddy）、`51820/udp`（WG Hub）、可配置 SSH 端口；**TCP 25 保持关闭**；Caddy + WG + Edge Spooler 常驻内存目标 `< 250MB` |
| **树莓派 5（ARM64）** | WireGuard Client + 核心宿主机 | 家庭内网（动态 WAN IP，无需端口映射） | `10.8.0.2/32` | 主动外连 `179.253.247.151:51820`（`PersistentKeepalive = 25`）；仅对 `wg0` 来自 `10.8.0.1` 放行 `2525`（Stalwart 内部 SMTP）、`3000`（Web/BFF）、`8080`（Stalwart Admin/JMAP）及局域网/WG SSH |

---

## 二、目录结构

```text
infra/
├── README.md                          # 本文档：逐步部署指南、验收清单与排障手册
├── .env.example                       # 统一配置模板（不含任何真实私钥与凭据）
├── scripts/
│   ├── common.sh                      # 公共日志、参数校验、模板渲染与 SSH 防锁死加固函数库
│   ├── gen-keys.sh                    # 本地 WireGuard 密钥对 + PSK + HMAC 密钥生成脚本（自动 chmod 600）
│   └── verify-tunnel.sh               # 双向连通性、延迟、权限、Watchdog 与 VPS 内存自动化验收脚本
├── vps/
│   ├── init-vps.sh                    # VPS 安全基线：系统更新、内核调优、UFW 规则、SSH 密钥登录加固
│   ├── setup-wireguard-hub.sh         # WireGuard Hub（wg0，10.8.0.1/24）安装与启用脚本
│   ├── setup-caddy.sh                 # Caddy 官方源安装、1C2G 内存保护与 Caddyfile 渲染校验脚本
│   └── templates/
│       ├── wg0.hub.conf.tmpl          # WireGuard Hub 配置模板
│       └── Caddyfile.tmpl             # Caddyfile 骨架（Web 邮箱反代 + Edge Spooler 入口）
└── pi5/
    ├── init-pi5.sh                    # 树莓派 5 ARM64 校验、Docker/Compose 安装、UFW 与 SSH 基线
    ├── setup-wireguard-client.sh      # WireGuard Client（10.8.0.2/32）与断线自动重连守护安装脚本
    ├── wg-watchdog.sh                 # 断线分级自愈脚本（Endpoint 刷新 -> 服务重启，适配动态 IP）
    ├── cloudflared-ssh-rescue.md      # 备用急救通道指南（Cloudflare Zero Trust SSH Tunnel）
    └── templates/
        ├── wg0.client.conf.tmpl       # WireGuard Client 配置模板（PersistentKeepalive = 25）
        ├── wg-watchdog.service        # systemd 保活检查服务单元
        └── wg-watchdog.timer          # systemd 每分钟定时巡检触发器
```

---

## 三、部署前准备与密钥规范

> **安全红线**：严禁向 Git 仓库提交 `.env`、`wg0.conf` 或任何真实私钥。所有密钥与环境文件必须设置 `chmod 600`。

### 步骤 0：云安全组与 DNS 预置

1. **VPS 云厂商安全组**：在云控制台放行入站规则 `80/tcp`、`443/tcp`、`443/udp`、`51820/udp` 及你的 SSH 端口（默认 `22/tcp`）。
2. **SSH 公钥登录确认**：确保 VPS 与树莓派 5 均已写入你的 `~/.ssh/authorized_keys`，并测试公钥登录成功（脚本内置防锁死校验，若未检测到有效公钥将自动拒绝关闭密码登录）。
3. **DNS A 记录（用于 Caddy 自动申请 HTTPS 证书）**：在 Cloudflare DNS 为以下两个子域添加 `A` 记录指向 `179.253.247.151`（申请证书期间建议先设为灰色云朵 DNS Only，避免代理模式干扰 ACME）：
   - `MAIL_WEB_DOMAIN`（如 `mail.yourdomain.com`）
   - `EDGE_INGEST_DOMAIN`（如 `ingest.yourdomain.com`）

### 步骤 1：在本地安全环境生成密钥对

在已安装 `wireguard-tools` 的本地电脑（或任一目标节点）拉取仓库后执行：

```bash
bash infra/scripts/gen-keys.sh --print-public
```

脚本会在已被 `.gitignore` 忽略的 `infra/secrets/` 目录生成（全部自动 `chmod 600`）：
- `infra/secrets/keys.env`（完整备份，请离线加密妥善保管）
- `infra/secrets/vps.secrets.env`（最小权限：仅含 VPS 私钥、Pi5 公钥、PSK、HMAC）
- `infra/secrets/pi5.secrets.env`（最小权限：仅含 Pi5 私钥、VPS 公钥、PSK）

---

## 四、逐步部署指南

### 阶段 A：配置 1C2G 公网 VPS（`179.253.247.151`）

1. 登录 VPS，拉取仓库并创建受保护的 `infra/.env`：

```bash
git clone https://github.com/wangyikai0708/SpaceY-OS.git
cd SpaceY-OS
cp infra/.env.example infra/.env
chmod 600 infra/.env
# 编辑 infra/.env，填入 vps.secrets.env 中的密钥及 ACME_EMAIL / MAIL_WEB_DOMAIN / EDGE_INGEST_DOMAIN
nano infra/.env
```

2. 执行 VPS 安全基线初始化（UFW 防火墙 + SSH 仅密钥登录 + 内核调优）：

```bash
sudo bash infra/vps/init-vps.sh
```

> 如修改了 `VPS_SSH_PORT` 为非 22 端口，**切勿立刻关闭当前终端**，请新开窗口验证 `ssh -p <新端口> user@179.253.247.151` 成功后再退出旧连接。

3. 部署并启用 WireGuard Hub（`wg0` / `10.8.0.1/24`）：

```bash
sudo bash infra/vps/setup-wireguard-hub.sh
```

4. 部署 Caddy 自动 HTTPS 反向代理（已内置 `GOMEMLIMIT=100MiB` 与 `MemoryMax=150M` 内存护栏）：

```bash
sudo bash infra/vps/setup-caddy.sh
```

---

### 阶段 B：配置树莓派 5（ARM64，家庭内网）

1. 在局域网登录树莓派 5，拉取仓库并准备 `infra/.env`：

```bash
git clone https://github.com/wangyikai0708/SpaceY-OS.git
cd SpaceY-OS
cp infra/.env.example infra/.env
chmod 600 infra/.env
# 编辑 infra/.env，填入 pi5.secrets.env 中的密钥及树莓派局域网段 PI5_LAN_CIDR
nano infra/.env
```

2. 执行树莓派 5 安全基线与 Docker / Docker Compose（ARM64）初始化：

```bash
sudo bash infra/pi5/init-pi5.sh
```

3. 部署 WireGuard Client（`10.8.0.2/32`、`PersistentKeepalive = 25`）与 `wg-watchdog.timer` 自动重连守护：

```bash
sudo bash infra/pi5/setup-wireguard-client.sh
```

4. （推荐）配置备用急救通道：按 [cloudflared-ssh-rescue.md](pi5/cloudflared-ssh-rescue.md) 在树莓派 5 部署独立 SSH 隧道，防止误操作失联。

---

## 五、验收清单

请依次完成以下 5 项验收并全部通过，即可进入 **T2（Stalwart 部署）** 与 **T3（Edge Spooler 部署）**：

### 1. 自动化基线验收脚本（两端执行）

```bash
# 在树莓派 5 上执行
sudo bash infra/scripts/verify-tunnel.sh --role pi5

# 在 VPS 上执行
sudo bash infra/scripts/verify-tunnel.sh --role vps
```

期望结果：全部输出 `[PASS]`，`FAIL=0`。

### 2. 双向 Ping 连通性与延迟验证

```bash
# 树莓派 -> VPS
ping -I wg0 -c 5 10.8.0.1

# VPS -> 树莓派
ping -I wg0 -c 5 10.8.0.2
```

期望结果：双向 `0% packet loss`，RTT 稳定（取决于家庭宽带到 VPS 的物理链路，一般为 10–80ms）。

### 3. 模拟树莓派断网恢复自动重连验证

在树莓派 5 上执行模拟断网（如物理拔网线 90 秒，或重启家用路由器，或短时断开网卡后恢复）：

```bash
# 示例（仅建议在接有本地显示器/串口或已配好自动恢复命令时用网卡模拟）：
sudo wg-quick down wg0
# 等待约 60-90 秒，观察 wg-watchdog.timer 自动拉起隧道
sudo journalctl -u wg-watchdog -n 20 --no-pager
sudo wg show wg0
ping -I wg0 -c 3 10.8.0.1
```

期望结果：无需人工干预，`wg-watchdog.timer` 在 1–2 分钟内自动恢复 `wg0` 隧道并重新建立握手，VPS 侧再次 `ping 10.8.0.2` 畅通；家庭宽带重新拨号更换公网 IP 后同样自动漫游重连。

### 4. VPS 内存与安全基线检查

在 VPS 上执行：

```bash
free -m
systemctl status caddy --no-pager | grep -E 'Active:|Memory:'
sudo ufw status verbose
stat -c '%a %U:%G %n' /etc/wireguard/wg0.conf infra/.env
```

期望结果：
- Caddy 常驻内存约 25–60 MB（远低于 150 MB 保护上限），整机为后续 Edge Spooler 留有充足余量（三组件合计 `< 250 MB`）。
- UFW 仅放行 `80/tcp`、`443/tcp+udp`、`51820/udp`、SSH 端口及 `wg0` 内部规则。
- `/etc/wireguard/wg0.conf` 与 `infra/.env` 权限均为 `600`。
- 从外部尝试 `ssh -o PubkeyAuthentication=no -o PasswordAuthentication=yes user@179.253.247.151` 被直接拒绝（`Permission denied (publickey)`）。

### 5. Caddy 边缘健康检查验证

```bash
curl -i "https://${MAIL_WEB_DOMAIN}/_vps/health"
```

期望结果：返回 `HTTP/2 200` 且响应体为 `ok`，证书由 Let's Encrypt / ZeroSSL 自动签发且有效。

---

## 六、常见问题排障

| 现象 | 排查命令与原因 | 解决方式 |
| :--- | :--- | :--- |
| `wg show` 无 `latest handshake` | 1. 云厂商安全组未放行 `51820/udp`（仅开 UFW 不够）<br>2. 两端公私钥填反或 PSK 不一致 | 检查云控制台安全组入站 UDP 51820；核对 VPS `PublicKey` 必须等于树莓派私钥推导出的公钥 |
| `ping` 通但 HTTP/大包卡死 | 家庭宽带 PPPoE MTU 较小导致 UDP 分片丢包 | 在两端 `infra/.env` 中将 `WG_MTU` 改为 `1380` 或 `1280`，重新运行 `setup-wireguard-*.sh` |
| Ubuntu 24.04 修改 SSH 端口未生效 | Ubuntu 24.04 默认启用 `ssh.socket` | 本项目 `common.sh` 已自动配置 `/etc/systemd/system/ssh.socket.d/override.conf`；可用 `ss -tlnp \| grep sshd` 验证监听端口 |
| Caddy 证书签发失败 | DNS 未指向 `179.253.247.151` 或 80/443 被安全组拦截 | 用 `dig +short <域名>` 确认解析，查看 `sudo journalctl -u caddy -n 50` |
