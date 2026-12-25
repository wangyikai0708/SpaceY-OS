#!/usr/bin/env bash
# SpaceY-OS 阶段一（T1）基础设施与 WireGuard 隧道自动化验收脚本
# 支持在 VPS 或树莓派 5 上运行，校验权限、隧道连通性与延迟、Keepalive、Watchdog 及 1C2G VPS 内存预算

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=./common.sh
source "${SCRIPT_DIR}/common.sh"

ROLE=""
WG_INTERFACE="wg0"
WG_VPS_IP="${WG_VPS_IP:-10.8.0.1}"
WG_PI5_IP="${WG_PI5_IP:-10.8.0.2}"
PING_COUNT=5
VPS_MEM_BUDGET_MB=250

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

usage() {
  cat <<'EOF'
用法：sudo bash infra/scripts/verify-tunnel.sh [选项]

选项：
  --role <vps|pi5>       指定当前验收节点角色（省略时按 wg0 本机 IP 自动判断）
  --vps-ip <IP>          WireGuard VPS Hub 内网 IP（默认：10.8.0.1）
  --pi5-ip <IP>          WireGuard 树莓派内网 IP（默认：10.8.0.2）
  --count <N>            ping 探测次数（默认：5）
  -h, --help             显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --role)
      [[ $# -ge 2 ]] || die "--role 需要指定 vps 或 pi5"
      ROLE="$2"
      shift 2
      ;;
    --vps-ip)
      [[ $# -ge 2 ]] || die "--vps-ip 需要指定 IP"
      WG_VPS_IP="$2"
      shift 2
      ;;
    --pi5-ip)
      [[ $# -ge 2 ]] || die "--pi5-ip 需要指定 IP"
      WG_PI5_IP="$2"
      shift 2
      ;;
    --count)
      [[ $# -ge 2 ]] || die "--count 需要指定次数"
      PING_COUNT="$2"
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

validate_ipv4 "WG_VPS_IP" "$WG_VPS_IP"
validate_ipv4 "WG_PI5_IP" "$WG_PI5_IP"

check_pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '  [PASS] %s\n' "$*"
}

check_warn() {
  WARN_COUNT=$((WARN_COUNT + 1))
  printf '  [WARN] %s\n' "$*"
}

check_fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '  [FAIL] %s\n' "$*"
}

# 自动识别角色
if [[ -z "$ROLE" ]]; then
  LOCAL_WG_IP="$(ip -4 addr show dev "$WG_INTERFACE" 2>/dev/null | awk '/inet / {split($2,a,"/"); print a[1]}' | head -n 1 || true)"
  if [[ "$LOCAL_WG_IP" == "$WG_VPS_IP" ]]; then
    ROLE="vps"
  elif [[ "$LOCAL_WG_IP" == "$WG_PI5_IP" ]]; then
    ROLE="pi5"
  else
    die "无法从 ${WG_INTERFACE} 自动识别节点角色（当前 IP：${LOCAL_WG_IP:-未启动}），请显式指定 --role vps 或 --role pi5。"
  fi
fi

if [[ "$ROLE" != "vps" && "$ROLE" != "pi5" ]]; then
  die "无效的 --role 值：${ROLE}（仅支持 vps 或 pi5）。"
fi

PEER_IP="$WG_PI5_IP"
if [[ "$ROLE" == "pi5" ]]; then
  PEER_IP="$WG_VPS_IP"
fi

printf '================================================================\n'
printf ' SpaceY-OS T1 自动化验收（节点角色：%s | 对端：%s）\n' "$ROLE" "$PEER_IP"
printf '================================================================\n'

# 1. 配置文件与 chmod 600 安全权限检查
if [[ -f /etc/wireguard/wg0.conf ]]; then
  PERMS="$(stat -c '%a' /etc/wireguard/wg0.conf 2>/dev/null || echo 'unknown')"
  if [[ "$PERMS" == "600" ]]; then
    check_pass "/etc/wireguard/wg0.conf 权限为 600"
  else
    check_fail "/etc/wireguard/wg0.conf 权限为 ${PERMS}（必须为 600，请执行 chmod 600 /etc/wireguard/wg0.conf）"
  fi
else
  check_fail "未找到 /etc/wireguard/wg0.conf"
fi

# 2. WireGuard 接口与握手状态检查
if ip link show dev "$WG_INTERFACE" >/dev/null 2>&1; then
  check_pass "WireGuard 接口 ${WG_INTERFACE} 已启动"
else
  check_fail "WireGuard 接口 ${WG_INTERFACE} 未启动"
fi

if command -v wg >/dev/null 2>&1; then
  LATEST_HS="$(wg show "$WG_INTERFACE" latest-handshakes 2>/dev/null | awk '{print $2}' | head -n 1 || true)"
  NOW_TS="$(date +%s)"
  if [[ -n "$LATEST_HS" && "$LATEST_HS" =~ ^[0-9]+$ && "$LATEST_HS" -gt 0 ]]; then
    HS_AGE=$(( NOW_TS - LATEST_HS ))
    if (( HS_AGE <= 180 )); then
      check_pass "WireGuard 最近握手正常（${HS_AGE} 秒前）"
    else
      check_warn "WireGuard 最近握手距今 ${HS_AGE} 秒（>180s），请检查对端在线状态或 NAT 保活"
    fi
  else
    check_fail "WireGuard 尚未完成首次握手（latest-handshake 为空）"
  fi
else
  check_fail "未安装 wg 命令"
fi

# 3. 双向 Ping 与 RTT 延迟验证
PING_OUT="$(ping -I "$WG_INTERFACE" -c "$PING_COUNT" -W 3 "$PEER_IP" 2>&1 || true)"
if echo "$PING_OUT" | grep -Eq '0% packet loss'; then
  RTT_LINE="$(echo "$PING_OUT" | grep -E 'rtt|round-trip' | tail -n 1 || true)"
  check_pass "Ping 对端 ${PEER_IP} 0% 丢包（${RTT_LINE:-延迟正常}）"
else
  check_fail "Ping 对端 ${PEER_IP} 失败或存在丢包"
  printf '%s\n' "$PING_OUT" | sed 's/^/         /'
fi

# 4. 防火墙（UFW / nftables）与 SSH 基线检查
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi 'Status: active'; then
  check_pass "UFW 防火墙已启用"
elif command -v nft >/dev/null 2>&1 && systemctl is-active --quiet nftables 2>/dev/null; then
  check_pass "nftables 防火墙已启用"
else
  check_fail "未检测到已启用的防火墙（UFW 或 nftables）"
fi

if grep -Eqs '^[[:space:]]*PasswordAuthentication[[:space:]]+no' \
   /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf; then
  check_pass "SSH 密码登录已禁用（仅允许密钥登录）"
else
  check_warn "未在 sshd_config 中检测到 PasswordAuthentication no"
fi

# 5. 分角色专项检查
if [[ "$ROLE" == "vps" ]]; then
  if systemctl is-active --quiet caddy 2>/dev/null; then
    check_pass "Caddy 服务运行正常"
  else
    check_fail "Caddy 服务未处于 active 状态"
  fi

  # 检查 Caddy 常驻内存与整机内存使用（目标：Caddy + WG + Spooler < 250MB）
  CADDY_PID="$(systemctl show -p MainPID --value caddy 2>/dev/null || echo 0)"
  if [[ "$CADDY_PID" =~ ^[0-9]+$ && "$CADDY_PID" -gt 0 && -r "/proc/${CADDY_PID}/status" ]]; then
    CADDY_RSS_KB="$(awk '/VmRSS:/ {print $2}' "/proc/${CADDY_PID}/status" || echo 0)"
    CADDY_RSS_MB=$(( CADDY_RSS_KB / 1024 ))
    if (( CADDY_RSS_MB <= 150 )); then
      check_pass "Caddy 常驻内存可控（RSS=${CADDY_RSS_MB} MB <= 150 MB）"
    else
      check_warn "Caddy 常驻内存偏高（RSS=${CADDY_RSS_MB} MB）"
    fi
  fi

  USED_MEM_MB="$(free -m | awk '/^Mem:/ {print $3}')"
  TOTAL_MEM_MB="$(free -m | awk '/^Mem:/ {print $2}')"
  if (( USED_MEM_MB <= VPS_MEM_BUDGET_MB )); then
    check_pass "VPS 当前总已用内存 ${USED_MEM_MB} MB / ${TOTAL_MEM_MB} MB（低于 ${VPS_MEM_BUDGET_MB} MB 基线）"
  elif (( USED_MEM_MB <= 600 )); then
    check_warn "VPS 当前总已用内存 ${USED_MEM_MB} MB / ${TOTAL_MEM_MB} MB（含系统基础进程，请确保业务常驻组件合计 < ${VPS_MEM_BUDGET_MB} MB）"
  else
    check_fail "VPS 内存占用偏高：${USED_MEM_MB} MB / ${TOTAL_MEM_MB} MB，请排查多余进程"
  fi
else
  # 树莓派 5 专项：ARM64、PersistentKeepalive=25、watchdog timer、Docker
  ARCH="$(uname -m)"
  if [[ "$ARCH" == "aarch64" || "$ARCH" == "arm64" ]]; then
    check_pass "树莓派架构为 ${ARCH}（ARM64）"
  else
    check_warn "当前架构为 ${ARCH}（非 ARM64）"
  fi

  KA_VAL="$(wg show "$WG_INTERFACE" persistent-keepalive 2>/dev/null | awk '{print $2}' | head -n 1 || true)"
  if [[ "$KA_VAL" == "25" ]]; then
    check_pass "WireGuard PersistentKeepalive = 25 已生效"
  else
    check_fail "WireGuard PersistentKeepalive 当前为 '${KA_VAL:-未设置}'（要求为 25）"
  fi

  if systemctl is-active --quiet wg-watchdog.timer 2>/dev/null; then
    check_pass "断线保活定时器 wg-watchdog.timer 运行正常"
  else
    check_fail "断线保活定时器 wg-watchdog.timer 未启用"
  fi

  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && systemctl is-active --quiet docker 2>/dev/null; then
    check_pass "Docker 与 Docker Compose v2 运行正常"
  else
    check_fail "Docker 或 Docker Compose v2 未就绪"
  fi
fi

printf '================================================================\n'
printf ' 验收汇总：PASS=%d | WARN=%d | FAIL=%d\n' "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT"
printf '================================================================\n'

if (( FAIL_COUNT > 0 )); then
  exit 1
fi
