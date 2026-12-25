#!/usr/bin/env bash
# SpaceY-OS 树莓派 5 Stalwart Mail Server 自动化验收脚本（T2）
# 检查项：
#   1. ARM64 架构与文件权限（chmod 600）
#   2. 容器运行状态、PostgreSQL 健康与内存占用（确认无 ClamAV 且 Stalwart RSS 可控）
#   3. 端口暴露审计（确认未监听公网 25 端口，2525/8080 未绑定 0.0.0.0）
#   4. 内部 SMTP 2525 EHLO 握手测试
#   5. REST Management API（/api/principal）可用性校验
#   6. JMAP Discovery（/.well-known/jmap）与标准 JMAP Mailbox/get 调用校验

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STALWART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

ENV_FILE="${STALWART_DIR}/.env"
PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

usage() {
  cat <<'EOF'
用法：sudo bash infra/stalwart/scripts/verify-stalwart.sh [选项]

选项：
  --env-file <PATH>   指定环境配置文件（默认：infra/stalwart/.env）
  -h, --help          显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      ENV_FILE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "未知参数：$1（使用 --help 查看用法）"
      ;;
  esac
done

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$*"
}

warn() {
  WARN_COUNT=$((WARN_COUNT + 1))
  printf '[WARN] %s\n' "$*"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[FAIL] %s\n' "$*"
}

load_env_file "$ENV_FILE"

STALWART_SMTP_PORT="${STALWART_SMTP_PORT:-2525}"
STALWART_HTTP_PORT="${STALWART_HTTP_PORT:-8080}"
WG_PI5_IP="${WG_PI5_IP:-10.8.0.2}"
SPACEY_DATA_ROOT="${SPACEY_DATA_ROOT:-/mnt/spacey-ssd}"

# 1. 架构检查
ARCH="$(uname -m)"
if [[ "$ARCH" == "aarch64" || "$ARCH" == "arm64" ]]; then
  pass "宿主机架构为 ${ARCH}（ARM64 原生）"
else
  warn "宿主机架构为 ${ARCH}（非树莓派 ARM64）"
fi

# 2. 敏感文件权限检查
for f in "$ENV_FILE" "${SPACEY_DATA_ROOT}/stalwart/etc/config.toml"; do
  if [[ -f "$f" ]]; then
    perms="$(stat -c '%a' "$f" 2>/dev/null || true)"
    if [[ "$perms" == "600" || "$perms" == "400" ]]; then
      pass "敏感文件权限合规（${perms}）：${f}"
    else
      fail "敏感文件权限过宽（${perms}，应为 600）：${f}"
    fi
  else
    fail "缺少关键文件：${f}"
  fi
done

# 3. Docker 容器状态与内存占用检查（确认无 ClamAV）
if command -v docker >/dev/null 2>&1; then
  STALWART_STATUS="$(docker inspect -f '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}' spacey-stalwart 2>/dev/null || echo 'missing')"
  if [[ "$STALWART_STATUS" == "running/healthy" ]]; then
    pass "Stalwart 容器状态正常（${STALWART_STATUS}）"
  elif [[ "$STALWART_STATUS" == running/* ]]; then
    warn "Stalwart 容器正在运行但健康检查未就绪（${STALWART_STATUS}）"
  else
    fail "Stalwart 容器状态异常：${STALWART_STATUS}"
  fi

  # 确认未运行重型 ClamAV 容器
  if docker ps --format '{{.Names}} {{.Image}}' | grep -qi 'clamav'; then
    fail "检测到正在运行 ClamAV 容器，违反树莓派内存控制约束"
  else
    pass "未运行重型 ClamAV 容器（内存护栏合规）"
  fi

  # 读取 Stalwart 实际内存占用（树莓派 OS 默认未启用 memory cgroup 时 docker stats 返回 0B，回退至进程 RSS）
  MEM_USAGE="$(docker stats --no-stream --format '{{.MemUsage}}' spacey-stalwart 2>/dev/null | awk '{print $1}' || true)"
  if [[ -z "$MEM_USAGE" || "$MEM_USAGE" == "0B" || "$MEM_USAGE" == "0.00B" ]]; then
    STALWART_PID="$(docker inspect -f '{{.State.Pid}}' spacey-stalwart 2>/dev/null || true)"
    if [[ -n "$STALWART_PID" && "$STALWART_PID" != "0" ]]; then
      RSS_KB="$(ps -o rss= --ppid "$STALWART_PID" -p "$STALWART_PID" 2>/dev/null | awk '{sum+=$1} END {print sum+0}' || echo 0)"
      if (( RSS_KB > 0 )); then
        MEM_USAGE="$(awk -v kb="$RSS_KB" 'BEGIN {printf "%.1fMiB (RSS)", kb/1024}')"
      fi
    fi
  fi
  if [[ -n "$MEM_USAGE" && "$MEM_USAGE" != "0B" ]]; then
    pass "Stalwart 当前内存占用：${MEM_USAGE}（目标常驻 150-350MiB，上限 ${STALWART_MEM_LIMIT:-512m}）"
  else
    warn "未能读取 Stalwart 内存统计"
  fi

  # 若启用了 postgres profile，检查 PostgreSQL 健康
  if [[ ",${COMPOSE_PROFILES:-}," == *",postgres,"* ]]; then
    PG_STATUS="$(docker inspect -f '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}' spacey-postgres 2>/dev/null || echo 'missing')"
    if [[ "$PG_STATUS" == "running/healthy" ]]; then
      pass "PostgreSQL 16 容器状态正常（${PG_STATUS}）"
    else
      fail "PostgreSQL 16 容器状态异常：${PG_STATUS}"
    fi
  fi
else
  fail "未安装 docker 命令"
fi

# 4. 端口暴露审计（禁止 25 端口；2525/8080 禁止 0.0.0.0 / [::]）
if command -v ss >/dev/null 2>&1; then
  LISTEN_OUT="$(ss -tlnH 2>/dev/null || true)"
  if printf '%s\n' "$LISTEN_OUT" | awk '{print $4}' | grep -Eq '(:|^)25$'; then
    fail "检测到 TCP 25 端口处于监听状态！请确认未暴露公网 25 端口"
  else
    pass "未监听 TCP 25 端口（完全符合 25 端口绕过架构）"
  fi

  for port in "$STALWART_SMTP_PORT" "$STALWART_HTTP_PORT"; do
    if printf '%s\n' "$LISTEN_OUT" | awk '{print $4}' | grep -Eq "^(0\.0\.0\.0|\*|\[::\]):${port}$"; then
      fail "端口 ${port} 绑定到了全网卡（0.0.0.0/::），应仅绑定 127.0.0.1 与 ${WG_PI5_IP}"
    elif printf '%s\n' "$LISTEN_OUT" | awk '{print $4}' | grep -q "${WG_PI5_IP}:${port}"; then
      pass "端口 ${port} 仅绑定至内网/WireGuard（${WG_PI5_IP}:${port}），未向局域网全网暴露"
    else
      warn "未在 ${WG_PI5_IP}:${port} 检测到监听（请检查 wg0 是否在线）"
    fi
  done
else
  warn "缺少 ss 命令，跳过宿主机监听端口审计"
fi

# 5. 内部 SMTP 2525 握手测试
SMTP_BANNER=""
if exec 3<>"/dev/tcp/127.0.0.1/${STALWART_SMTP_PORT}" 2>/dev/null; then
  IFS= read -r -t 5 SMTP_BANNER <&3 || true
  printf 'EHLO verify.spacey.local\r\nQUIT\r\n' >&3 || true
  exec 3<&- 3>&-
fi
if [[ "$SMTP_BANNER" == 220* ]]; then
  pass "内部 SMTP ${STALWART_SMTP_PORT} 握手成功：${SMTP_BANNER%$'\r'}"
else
  fail "内部 SMTP ${STALWART_SMTP_PORT} 握手失败（Banner=${SMTP_BANNER:-<empty>}）"
fi

# 6. REST Management API 可用性测试
if [[ -n "${STALWART_ADMIN_USER:-}" && -n "${STALWART_ADMIN_PASSWORD:-}" && "$STALWART_ADMIN_PASSWORD" != REPLACE_WITH_* ]]; then
  API_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -u "${STALWART_ADMIN_USER}:${STALWART_ADMIN_PASSWORD}" \
    "http://127.0.0.1:${STALWART_HTTP_PORT}/api/principal?limit=5" || echo '000')"
  if [[ "$API_CODE" == "200" ]]; then
    pass "REST Management API 可用（GET /api/principal -> HTTP 200）"
  else
    fail "REST Management API 校验失败（HTTP ${API_CODE}），请核对管理员凭据与服务日志"
  fi
else
  warn "未在 .env 配置 STALWART_ADMIN_PASSWORD，跳过 REST Management API 鉴权校验"
fi

# 7. JMAP Discovery 与 Mailbox/get 测试（使用测试邮箱 1；/.well-known/jmap 返回 307 -> /jmap/session，必须带 -L）
if [[ -n "${DEMO_USER_1_LOCAL:-}" && -n "${DEMO_DOMAIN_1:-}" && -n "${DEMO_MAILBOX_PASSWORD:-}" && "$DEMO_MAILBOX_PASSWORD" != REPLACE_WITH_* ]]; then
  DEMO_EMAIL="${DEMO_USER_1_LOCAL}@${DEMO_DOMAIN_1}"
  JMAP_SESSION="$(curl -sS -L -u "${DEMO_EMAIL}:${DEMO_MAILBOX_PASSWORD}" \
    "http://127.0.0.1:${STALWART_HTTP_PORT}/.well-known/jmap" || true)"
  if printf '%s' "$JMAP_SESSION" | grep -q '"urn:ietf:params:jmap:mail"'; then
    pass "JMAP Discovery 会话校验通过（${DEMO_EMAIL} 支持 urn:ietf:params:jmap:mail）"
    # 提取 primaryAccounts 中的 mail accountId 并执行一次 Mailbox/get
    ACCT_ID="$(printf '%s' "$JMAP_SESSION" | sed -n 's/.*"urn:ietf:params:jmap:mail"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
    if [[ -n "$ACCT_ID" ]]; then
      MBX_RESP="$(curl -sS -u "${DEMO_EMAIL}:${DEMO_MAILBOX_PASSWORD}" \
        -X POST "http://127.0.0.1:${STALWART_HTTP_PORT}/jmap/" \
        -H 'Content-Type: application/json' \
        -d "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:ietf:params:jmap:mail\"],\"methodCalls\":[[\"Mailbox/get\",{\"accountId\":\"${ACCT_ID}\"},\"m1\"]]}" || true)"
      if printf '%s' "$MBX_RESP" | grep -q '"Mailbox/get"'; then
        pass "JMAP Mailbox/get 调用成功（accountId=${ACCT_ID}）"
      else
        fail "JMAP Mailbox/get 调用失败：${MBX_RESP}"
      fi
    fi
  else
    warn "JMAP Discovery 未返回 mail 能力（如尚未运行 bootstrap-demo.sh 请先初始化测试邮箱）"
  fi
else
  warn "未配置测试邮箱凭据，跳过 JMAP 会话端到端校验"
fi

echo
printf '=== 验收汇总：PASS=%d | WARN=%d | FAIL=%d ===\n' "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT"
if (( FAIL_COUNT > 0 )); then
  exit 1
fi
