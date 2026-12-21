#!/usr/bin/env bash
# SpaceY-OS VPS WireGuard Hub（wg0）安装与启用脚本（幂等）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=../scripts/common.sh
source "${INFRA_DIR}/scripts/common.sh"

ENV_FILE="${INFRA_DIR}/.env"
TEMPLATE_FILE="${SCRIPT_DIR}/templates/wg0.hub.conf.tmpl"
TARGET_CONF="/etc/wireguard/wg0.conf"
RENDER_ONLY=""

usage() {
  cat <<'EOF'
用法：sudo bash infra/vps/setup-wireguard-hub.sh [选项]

选项：
  --env <路径>              指定 .env 配置文件路径（默认：infra/.env）
  --render-only <输出路径>  仅渲染配置到指定文件（不安装软件、不修改系统服务，用于干跑测试）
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
export WG_PORT="${WG_PORT:-51820}"
export WG_MTU="${WG_MTU:-1420}"

require_var "WG_VPS_PRIVATE_KEY"
require_var "WG_PI5_PUBLIC_KEY"

validate_ipv4 "VPS_PUBLIC_IP" "$VPS_PUBLIC_IP"
validate_ipv4 "WG_VPS_IP" "$WG_VPS_IP"
validate_ipv4 "WG_PI5_IP" "$WG_PI5_IP"
validate_port "WG_PORT" "$WG_PORT"
validate_wg_key "WG_VPS_PRIVATE_KEY" "$WG_VPS_PRIVATE_KEY"
validate_wg_key "WG_PI5_PUBLIC_KEY" "$WG_PI5_PUBLIC_KEY"

if ! [[ "$WG_MTU" =~ ^[0-9]+$ ]] || (( WG_MTU < 1280 || WG_MTU > 1500 )); then
  die "WG_MTU 无效：${WG_MTU}（有效范围 1280-1500）。"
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

# 2. 渲染 /etc/wireguard/wg0.conf（严格 600 权限，变更检测避免无谓抖动）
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
  log_info "已写入 ${TARGET_CONF}（root:root，权限 600）。"
fi

# 3. 启用开机自启并启动/按需重载服务
systemctl enable wg-quick@wg0 >/dev/null

if systemctl is-active --quiet wg-quick@wg0; then
  if [[ "$CONFIG_CHANGED" == "true" ]]; then
    log_info "配置已变更，正在重启 wg-quick@wg0..."
    systemctl restart wg-quick@wg0
  else
    log_info "wg-quick@wg0 已在运行且配置无变更，无需重启。"
  fi
else
  log_info "正在启动 wg-quick@wg0..."
  systemctl start wg-quick@wg0
fi

log_info "VPS WireGuard Hub 状态："
wg show wg0
log_info "VPS WireGuard Hub 部署完成！请确认云厂商安全组已放行 UDP ${WG_PORT}。"
