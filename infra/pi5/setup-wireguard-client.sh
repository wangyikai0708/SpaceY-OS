#!/usr/bin/env bash
# SpaceY-OS 树莓派 5 WireGuard Client（wg0）与断线自动重连守护安装脚本（幂等）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=../scripts/common.sh
source "${INFRA_DIR}/scripts/common.sh"

ENV_FILE="${INFRA_DIR}/.env"
TEMPLATE_FILE="${SCRIPT_DIR}/templates/wg0.client.conf.tmpl"
WATCHDOG_SRC="${SCRIPT_DIR}/wg-watchdog.sh"
WATCHDOG_SERVICE_SRC="${SCRIPT_DIR}/templates/wg-watchdog.service"
WATCHDOG_TIMER_SRC="${SCRIPT_DIR}/templates/wg-watchdog.timer"
TARGET_CONF="/etc/wireguard/wg0.conf"
RENDER_ONLY=""
SKIP_WATCHDOG="false"

usage() {
  cat <<'EOF'
用法：sudo bash infra/pi5/setup-wireguard-client.sh [选项]

选项：
  --env <路径>              指定 .env 配置文件路径（默认：infra/.env）
  --render-only <输出路径>  仅渲染 wg0.conf 到指定文件（用于干跑测试）
  --skip-watchdog           仅部署 WireGuard Client，不安装断线重连 watchdog 定时器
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
    --render-only)
      [[ $# -ge 2 ]] || die "--render-only 需要指定输出文件路径"
      RENDER_ONLY="$2"
      shift 2
      ;;
    --skip-watchdog)
      SKIP_WATCHDOG="true"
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

load_env_file "$ENV_FILE"

export VPS_PUBLIC_IP="${VPS_PUBLIC_IP:-179.253.247.151}"
export WG_VPS_IP="${WG_VPS_IP:-10.8.0.1}"
export WG_PI5_IP="${WG_PI5_IP:-10.8.0.2}"
export WG_SUBNET="${WG_SUBNET:-10.8.0.0/24}"
export WG_PORT="${WG_PORT:-51820}"
export WG_MTU="${WG_MTU:-1420}"
export WG_KEEPALIVE="${WG_KEEPALIVE:-25}"
WG_MAX_HANDSHAKE_AGE="${WG_MAX_HANDSHAKE_AGE:-180}"

require_var "WG_PI5_PRIVATE_KEY"
require_var "WG_VPS_PUBLIC_KEY"

validate_ipv4 "VPS_PUBLIC_IP" "$VPS_PUBLIC_IP"
validate_ipv4 "WG_VPS_IP" "$WG_VPS_IP"
validate_ipv4 "WG_PI5_IP" "$WG_PI5_IP"
validate_port "WG_PORT" "$WG_PORT"
validate_wg_key "WG_PI5_PRIVATE_KEY" "$WG_PI5_PRIVATE_KEY"
validate_wg_key "WG_VPS_PUBLIC_KEY" "$WG_VPS_PUBLIC_KEY"

if ! [[ "$WG_MTU" =~ ^[0-9]+$ ]] || (( WG_MTU < 1280 || WG_MTU > 1500 )); then
  die "WG_MTU 无效：${WG_MTU}（有效范围 1280-1500）。"
fi

if ! [[ "$WG_KEEPALIVE" =~ ^[0-9]+$ ]] || (( WG_KEEPALIVE < 10 || WG_KEEPALIVE > 60 )); then
  die "WG_KEEPALIVE 必须在 10-60 秒之间（强制推荐 25，以确保穿透家庭 NAT），当前值：${WG_KEEPALIVE}"
fi
if [[ "$WG_KEEPALIVE" != "25" ]]; then
  log_warn "当前 WG_KEEPALIVE=${WG_KEEPALIVE}，项目基线推荐值为 25 秒。"
fi

if [[ -n "${WG_PRESHARED_KEY:-}" && "${WG_PRESHARED_KEY}" != REPLACE_WITH_* ]]; then
  validate_wg_key "WG_PRESHARED_KEY" "$WG_PRESHARED_KEY"
  export WG_PRESHARED_KEY_LINE=$'PresharedKey = '"${WG_PRESHARED_KEY}"$'\n'
else
  export WG_PRESHARED_KEY_LINE=""
fi

if [[ -n "$RENDER_ONLY" ]]; then
  umask 077
  mkdir -p "$(dirname "$RENDER_ONLY")"
  render_template "$TEMPLATE_FILE" "$RENDER_ONLY" 600
  log_info "已完成干跑渲染（权限 600）：${RENDER_ONLY}"
  exit 0
fi

require_root

# 1. 安装 WireGuard（幂等）
if ! command -v wg >/dev/null 2>&1 || ! command -v wg-quick >/dev/null 2>&1; then
  log_info "安装 WireGuard 工具包..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq wireguard wireguard-tools
else
  log_info "WireGuard 已安装：$(wg --version)"
fi

# 2. 渲染 /etc/wireguard/wg0.conf（严格 600 权限）
umask 077
mkdir -p /etc/wireguard
chmod 700 /etc/wireguard

TMP_CONF="$(mktemp /etc/wireguard/.wg0.conf.tmp.XXXXXX)"
trap 'rm -f "$TMP_CONF"' EXIT
render_template "$TEMPLATE_FILE" "$TMP_CONF" 600

CONFIG_CHANGED="true"
if [[ -f "$TARGET_CONF" ]] && cmp -s "$TMP_CONF" "$TARGET_CONF"; then
  CONFIG_CHANGED="false"
  log_info "检测到 ${TARGET_CONF} 内容未变化，保持现有配置。"
else
  if [[ -f "$TARGET_CONF" ]]; then
    cp -a "$TARGET_CONF" "${TARGET_CONF}.bak.$(date +%s)"
    chmod 600 "${TARGET_CONF}.bak."* 2>/dev/null || true
  fi
  mv -f "$TMP_CONF" "$TARGET_CONF"
  chown root:root "$TARGET_CONF"
  chmod 600 "$TARGET_CONF"
  log_info "已写入 ${TARGET_CONF}（root:root，权限 600，PersistentKeepalive=${WG_KEEPALIVE}）。"
fi

# 3. 启用开机自启并启动 wg-quick@wg0
systemctl enable wg-quick@wg0 >/dev/null
if systemctl is-active --quiet wg-quick@wg0; then
  if [[ "$CONFIG_CHANGED" == "true" ]]; then
    log_info "配置已变更，正在重启 wg-quick@wg0..."
    systemctl restart wg-quick@wg0
  else
    log_info "wg-quick@wg0 已在运行且配置无变更。"
  fi
else
  log_info "正在启动 wg-quick@wg0..."
  systemctl start wg-quick@wg0
fi

# 4. 安装断线保活/自动重连 systemd timer（兼容家庭宽带动态 IP 变更）
if [[ "$SKIP_WATCHDOG" == "true" ]]; then
  log_warn "已按参数 --skip-watchdog 跳过安装断线重连定时器。"
else
  log_info "安装 WireGuard 断线保活与自动重连守护（wg-watchdog.timer）..."
  install -m 0755 "$WATCHDOG_SRC" /usr/local/sbin/spacey-wg-watchdog.sh
  install -m 0644 "$WATCHDOG_SERVICE_SRC" /etc/systemd/system/wg-watchdog.service
  install -m 0644 "$WATCHDOG_TIMER_SRC" /etc/systemd/system/wg-watchdog.timer

  mkdir -p /etc/spacey
  chmod 700 /etc/spacey
  cat > /etc/spacey/wg-watchdog.env <<EOF
WG_INTERFACE=wg0
WG_VPS_IP=${WG_VPS_IP}
VPS_PUBLIC_IP=${VPS_PUBLIC_IP}
WG_PORT=${WG_PORT}
WG_VPS_PUBLIC_KEY=${WG_VPS_PUBLIC_KEY}
WG_KEEPALIVE=${WG_KEEPALIVE}
WG_MAX_HANDSHAKE_AGE=${WG_MAX_HANDSHAKE_AGE}
EOF
  chmod 600 /etc/spacey/wg-watchdog.env

  systemctl daemon-reload
  systemctl enable --now wg-watchdog.timer >/dev/null
  log_info "wg-watchdog.timer 已启用（每 60 秒检测隧道状态并在异常时自动重连）。"
fi

log_info "树莓派 WireGuard Client 状态："
wg show wg0
log_info "下一步请执行验收脚本：sudo bash infra/scripts/verify-tunnel.sh --role pi5"
