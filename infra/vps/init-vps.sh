#!/usr/bin/env bash
# SpaceY-OS 1C2G 公网 VPS 初始化与安全基线脚本（幂等）
# 目标节点：179.253.247.151（TCP 25 入站/出站封锁）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=../scripts/common.sh
source "${INFRA_DIR}/scripts/common.sh"

ENV_FILE="${INFRA_DIR}/.env"
SKIP_SSH="false"
FORCE_SSH_HARDENING="false"

usage() {
  cat <<'EOF'
用法：sudo bash infra/vps/init-vps.sh [选项]

选项：
  --env <路径>              指定 .env 配置文件路径（默认：infra/.env）
  --skip-ssh                跳过 SSH 加固（仅初始化系统与 UFW 防火墙）
  --force-ssh-hardening     跳过 authorized_keys 检测强制关闭密码登录（慎用）
  -h, --help                显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env)
      [[ $# -ge 2 ]] || die "--env 需要指定文件路径"
      ENV_FILE="$2"
      shift 2
      ;;
    --skip-ssh)
      SKIP_SSH="true"
      shift
      ;;
    --force-ssh-hardening)
      FORCE_SSH_HARDENING="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "未知参数：$1（使用 --help 查看帮助）"
      ;;
  esac
done

require_root
load_env_file "$ENV_FILE"

SSH_PORT="${VPS_SSH_PORT:-${SSH_PORT:-22}}"
WG_PORT="${WG_PORT:-51820}"
WG_PI5_IP="${WG_PI5_IP:-10.8.0.2}"
TIMEZONE="${TIMEZONE:-Asia/Shanghai}"
VPS_SSH_PERMIT_ROOT="${VPS_SSH_PERMIT_ROOT:-prohibit-password}"
VPS_ADMIN_USER="${VPS_ADMIN_USER:-root}"

validate_port "VPS_SSH_PORT" "$SSH_PORT"
validate_port "WG_PORT" "$WG_PORT"
validate_ipv4 "WG_PI5_IP" "$WG_PI5_IP"

log_info "开始初始化 VPS 安全基线（SSH=${SSH_PORT}, WG=${WG_PORT}/udp, TZ=${TIMEZONE}）..."

# 1. 基础系统工具与时区配置
export DEBIAN_FRONTEND=noninteractive
log_info "更新软件源并安装基础工具..."
apt-get update -qq
apt-get install -y -qq \
  ufw \
  curl \
  ca-certificates \
  gnupg \
  iproute2 \
  iputils-ping \
  jq \
  chrony \
  unattended-upgrades

if command -v timedatectl >/dev/null 2>&1; then
  timedatectl set-timezone "$TIMEZONE" || log_warn "设置时区 ${TIMEZONE} 失败，请手动检查。"
fi

# 2. 轻量内核网络参数调优（适配 1C2G VPS，保持低内存占用）
log_info "写入 VPS 内核安全与网络调优参数..."
cat > /etc/sysctl.d/99-spacey-vps.conf <<'EOF'
# SpaceY-OS VPS 网络与安全基线（无需公网转发，保持 ip_forward=0）
net.ipv4.ip_forward = 0
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.default.rp_filter = 1
net.ipv4.tcp_syncookies = 1
net.ipv4.icmp_echo_ignore_broadcasts = 1
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
vm.swappiness = 10
EOF
sysctl --system >/dev/null 2>&1 || log_warn "部分 sysctl 参数在当前虚拟化环境中不支持，已跳过。"

# 3. UFW 防火墙基线（仅放行 80/tcp、443/tcp+udp、51820/udp 及可配置 SSH 端口）
log_info "配置 UFW 防火墙规则..."
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null

# SSH 限速放行（防止暴力破解，零额外常驻内存开销）
ufw limit "${SSH_PORT}/tcp" comment 'SpaceY SSH' >/dev/null
ufw allow 80/tcp comment 'SpaceY Caddy HTTP' >/dev/null
ufw allow 443/tcp comment 'SpaceY Caddy HTTPS' >/dev/null
ufw allow 443/udp comment 'SpaceY Caddy HTTP3' >/dev/null
ufw allow "${WG_PORT}/udp" comment 'SpaceY WireGuard Hub' >/dev/null
ufw allow in on wg0 from "${WG_PI5_IP}/32" comment 'SpaceY Pi5 over WireGuard' >/dev/null

# 如使用自定义 SSH 端口且当前仍通过 22 端口连接，给出明确提醒
if [[ "$SSH_PORT" != "22" ]]; then
  log_warn "检测到自定义 SSH 端口 ${SSH_PORT}。请在保持当前 SSH 会话不断开的情况下，新开终端测试 ssh -p ${SSH_PORT} 登录成功后再关闭旧会话！"
fi

ufw --force enable >/dev/null
ufw status verbose

# 4. SSH 安全加固（禁用密码登录、仅允许密钥登录）
if [[ "$SKIP_SSH" == "true" ]]; then
  log_warn "已按参数 --skip-ssh 跳过 SSH 加固。"
else
  apply_ssh_hardening "$SSH_PORT" "$VPS_SSH_PERMIT_ROOT" "$VPS_ADMIN_USER" "$FORCE_SSH_HARDENING"
fi

log_info "VPS 安全基线初始化完成！下一步请执行：sudo bash infra/vps/setup-wireguard-hub.sh"
