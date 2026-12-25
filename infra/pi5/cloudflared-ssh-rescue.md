# 树莓派 5 备用急救通道指南（Cloudflare Tunnel / `cloudflared` SSH）

## 为什么需要备用急救通道

主链路通过 **WireGuard（树莓派 5 → VPS `179.253.247.151:51820`）** 承载所有生产流量（HTTPS、内部 SMTP 2525、日常运维）。
但当出现以下极端情况时，主通道可能暂时不可用：

- 远程修改 WireGuard 配置或 VPS UFW 规则失误导致隧道断开；
- 公网 VPS 厂商机房维护、宿主机宕机或 IP 临时不可达；
- 人在外面无法接入家庭局域网，又需要登录树莓派排障。

部署一条 **仅用于 SSH 急救、独立于 VPS 的 `cloudflared` 隧道**（ARM64 原生，常驻内存约 20–30MB），可以保证在任何时刻都能远程安全登录树莓派 5 恢复系统。

> **安全定位**：此通道仅供 SSH 运维急救，**不承载** Web 邮件业务或大附件转发；生产流量仍走 WireGuard + VPS。

---

## 一、在树莓派 5（ARM64）上安装 `cloudflared`

确认架构为 `aarch64` / `arm64` 后，从 Cloudflare 官方 apt 源安装：

```bash
uname -m  # 应输出 aarch64

sudo mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg \
  | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null

echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
  | sudo tee /etc/apt/sources.list.d/cloudflared.list

sudo apt-get update && sudo apt-get install -y cloudflared
cloudflared --version
```

---

## 二、在 Cloudflare Zero Trust 创建 SSH 急救隧道

1. 登录 [Cloudflare Zero Trust Dashboard](https://one.dash.cloudflare.com/) → **Networks → Tunnels → Create a tunnel**。
2. 选择 **Cloudflared**，命名为 `pi5-ssh-rescue`。
3. 复制页面生成的安装命令中的 Tunnel Token（**严禁将 Token 提交到 Git 仓库**）。
4. 在树莓派 5 上将 Token 写入仅 root 可读的环境文件或直接使用官方服务注册命令：

```bash
# 方式 A（推荐）：官方 systemd 服务安装（Token 仅落盘于 root 可读的 systemd unit）
sudo cloudflared service install <YOUR_CLOUDFLARED_TUNNEL_TOKEN>
sudo systemctl enable --now cloudflared
sudo systemctl status cloudflared --no-pager
```

5. 回到 Cloudflare Dashboard，在隧道的 **Public Hostname** 中新增一条规则：
   - **Subdomain**：`ssh-rescue`（例如 `ssh-rescue.yourdomain.com`，可自定义隐蔽前缀）
   - **Domain**：选择托管在 Cloudflare 的自有域名
   - **Service Type**：`SSH`
   - **URL**：`localhost:22`（若修改了树莓派 `PI5_SSH_PORT`，请替换为对应端口）

---

## 三、配置 Zero Trust Access 访问保护（强烈建议）

即使树莓派 SSH 已禁用密码登录、仅允许公钥登录，仍强烈建议在 Cloudflare Zero Trust 为 `ssh-rescue.yourdomain.com` 套一层 Access 策略：

1. 进入 **Access → Applications → Add an application → Self-hosted**。
2. 域名填写 `ssh-rescue.yourdomain.com`。
3. 策略（Policy）仅放行你本人的邮箱（One-time PIN 或 GitHub/Google OAuth），拒绝其他所有请求。

---

## 四、在本地电脑通过急救通道登录树莓派

1. 本地电脑安装 `cloudflared`（macOS：`brew install cloudflared`；Windows：`winget install Cloudflare.cloudflared`）。
2. 在本地 `~/.ssh/config` 中添加：

```sshconfig
Host pi5-rescue
  HostName ssh-rescue.yourdomain.com
  User <你的树莓派用户名>
  IdentityFile ~/.ssh/id_ed25519
  ProxyCommand cloudflared access ssh --hostname %h
```

3. 执行登录验收：

```bash
ssh pi5-rescue
```

首次连接会自动弹出浏览器完成 Zero Trust 认证，随后进入 SSH 公钥鉴权并登录树莓派。

---

## 五、日常运维与停用

- 排查 WireGuard 故障时通过 `ssh pi5-rescue` 登录树莓派，检查 `sudo journalctl -u wg-quick@wg0 -u wg-watchdog -n 50`。
- 如需临时关闭急救通道：`sudo systemctl stop cloudflared`；恢复：`sudo systemctl start cloudflared`。
