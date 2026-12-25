# SpaceY-OS

多域名自建邮箱管理系统（基于树莓派 5 ARM64 + 1C2G 公网 VPS + WireGuard + Stalwart Mail Server + Cloudflare Email Routing + AWS SES / Resend）。

## 目录结构

- `infra/`：阶段一基础设施初始化、安全基线、WireGuard 内网隧道、Caddy 反向代理及运维验收脚本（见 `infra/README.md`）。

## 安全约束

- 严禁向仓库提交任何真实私钥、API Token、数据库密码或 `.env` 文件。
- 所有宿主机密钥与配置文件（如 `.env`、`/etc/wireguard/wg0.conf`）权限必须为 `chmod 600`。
