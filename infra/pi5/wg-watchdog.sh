#!/usr/bin/env bash
# SpaceY-OS 树莓派 WireGuard 断线保活与自动重连检测脚本
# 由 systemd wg-watchdog.timer 每分钟触发一次，兼容家庭宽带断网/重启/动态公网 IP 变更

set -euo pipefail

WG_INTERFACE="${WG_INTERFACE:-wg0}"
WG_VPS_IP="${WG_VPS_IP:-10.8.0.1}"
VPS_PUBLIC_IP="${VPS_PUBLIC_IP:-179.253.247.151}"
WG_PORT="${WG_PORT:-51820}"
WG_VPS_PUBLIC_KEY="${WG_VPS_PUBLIC_KEY:-}"
WG_KEEPALIVE="${WG_KEEPALIVE:-25}"
WG_MAX_HANDSHAKE_AGE="${WG_MAX_HANDSHAKE_AGE:-180}"
LOCK_FILE="/run/spacey-wg-watchdog.lock"

log_msg() {
  local level="$1"
  shift
  printf '[wg-watchdog][%s] %s %s\n' "$level" "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
  if command -v logger >/dev/null 2>&1; then
    logger -t spacey-wg-watchdog -p "daemon.${level}" "$*" || true
  fi
}

# 防并发重入锁（若上一次重连仍在进行，则跳过本次巡检）
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    log_msg notice "检测到已有 watchdog 实例正在运行，跳过本轮巡检。"
    exit 0
  fi
fi

ping_hub() {
  ping -I "$WG_INTERFACE" -c 3 -W 3 -q "$WG_VPS_IP" >/dev/null 2>&1
}

get_handshake_age() {
  local now latest
  now="$(date +%s)"
  latest="$(wg show "$WG_INTERFACE" latest-handshakes 2>/dev/null | awk '{print $2}' | head -n 1 || true)"
  if [[ -z "$latest" || ! "$latest" =~ ^[0-9]+$ || "$latest" -eq 0 ]]; then
    echo "-1"
    return
  fi
  echo $(( now - latest ))
}

# 1. 检查接口是否存在并处于 UP 状态
if ! ip link show dev "$WG_INTERFACE" >/dev/null 2>&1; then
  log_msg warning "未检测到接口 ${WG_INTERFACE}，正在尝试启动 wg-quick@${WG_INTERFACE}..."
  if systemctl restart "wg-quick@${WG_INTERFACE}"; then
    sleep 5
  else
    log_msg err "启动 wg-quick@${WG_INTERFACE} 失败，等待下一轮重试。"
    exit 1
  fi
fi

# 2. 双向连通性与握手新鲜度检测
HANDSHAKE_AGE="$(get_handshake_age)"
if ping_hub; then
  if (( HANDSHAKE_AGE >= 0 && HANDSHAKE_AGE > WG_MAX_HANDSHAKE_AGE )); then
    log_msg notice "隧道连通正常（ping ${WG_VPS_IP} OK），但握手已过去 ${HANDSHAKE_AGE}s。"
  fi
  exit 0
fi

log_msg warning "无法 ping 通 VPS Hub（${WG_VPS_IP}），最近握手间隔=${HANDSHAKE_AGE}s，开始分级自愈..."

# 3. 一级自愈：轻量刷新 Peer Endpoint 与 Keepalive（处理家庭宽带 NAT 映射过期或动态 IP 切换）
if [[ -n "$WG_VPS_PUBLIC_KEY" ]]; then
  log_msg notice "执行一级自愈：刷新 WireGuard Endpoint (${VPS_PUBLIC_IP}:${WG_PORT}) 与 Keepalive=${WG_KEEPALIVE}..."
  wg set "$WG_INTERFACE" \
    peer "$WG_VPS_PUBLIC_KEY" \
    endpoint "${VPS_PUBLIC_IP}:${WG_PORT}" \
    persistent-keepalive "$WG_KEEPALIVE" || true
  sleep 5
  if ping_hub; then
    log_msg notice "一级自愈成功：WireGuard 隧道已恢复连通（${WG_VPS_IP} 可达）。"
    exit 0
  fi
fi

# 4. 二级自愈：完整重启 wg-quick@wg0 服务（重建内核接口、路由与 UDP Socket）
log_msg warning "一级自愈未恢复，执行二级自愈：systemctl restart wg-quick@${WG_INTERFACE}..."
if systemctl restart "wg-quick@${WG_INTERFACE}"; then
  sleep 5
  if ping_hub; then
    log_msg notice "二级自愈成功：wg-quick@${WG_INTERFACE} 重启后隧道已恢复连通。"
    exit 0
  fi
fi

log_msg err "隧道仍未恢复（可能家庭宽带离线或 VPS 侧不可达），将在 60 秒后自动继续重试。"
exit 1
