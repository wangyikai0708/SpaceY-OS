#!/usr/bin/env bash
# SpaceY-OS 多域名测试域名与邮箱一键初始化脚本（幂等）
# 作用：通过 Stalwart REST Management API（/api/principal）创建至少 2 个测试域名及对应多域名测试邮箱，
#       方便在阶段一 T2 立即验证多域名建号、REST API、JMAP 及站内多域名互发。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STALWART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

ENV_FILE="${STALWART_DIR}/.env"
DRY_RUN="false"

usage() {
  cat <<'EOF'
用法：bash infra/stalwart/scripts/bootstrap-demo.sh [选项]

选项：
  --env-file <PATH>   指定环境配置文件（默认：infra/stalwart/.env）
  --dry-run           仅打印将要调用的 REST API 请求（脱敏密码），不实际写入
  -h, --help          显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      ENV_FILE="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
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

load_env_file "$ENV_FILE"

require_command curl
require_port STALWART_HTTP_PORT
require_env STALWART_ADMIN_USER
require_env STALWART_ADMIN_PASSWORD
require_env DEMO_DOMAIN_1
require_env DEMO_DOMAIN_2
require_env DEMO_USER_1_LOCAL
require_env DEMO_USER_2_LOCAL
require_env DEMO_MAILBOX_PASSWORD

if [[ "$DEMO_DOMAIN_1" == "$DEMO_DOMAIN_2" ]]; then
  die "DEMO_DOMAIN_1 与 DEMO_DOMAIN_2 必须为两个不同域名，以便验证多域名能力。"
fi

API_BASE="http://127.0.0.1:${STALWART_HTTP_PORT}"
AUTH_CRED="${STALWART_ADMIN_USER}:${STALWART_ADMIN_PASSWORD}"

# JSON 安全转义辅助（仅依赖标准工具，避免引号/反斜杠破坏 payload）
json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

principal_exists() {
  local name="$1"
  local resp http_code body
  resp="$(curl -sS -w '\n%{http_code}' -u "$AUTH_CRED" "${API_BASE}/api/principal/${name}")"
  http_code="${resp##*$'\n'}"
  body="${resp%$'\n'*}"
  # Stalwart v0.15 在查无此项时同样返回 HTTP 200 与 {"error":"notFound",...}，必须校验响应体
  [[ "$http_code" == "200" ]] \
    && printf '%s' "$body" | grep -q '"data"' \
    && ! printf '%s' "$body" | grep -q '"error"'
}

ensure_domain() {
  local domain="$1"
  local desc="$2"
  local payload
  payload="$(printf '{"type":"domain","name":"%s","description":"%s"}' \
    "$(json_escape "$domain")" "$(json_escape "$desc")")"

  if [[ "$DRY_RUN" == "true" ]]; then
    log_info "[DRY-RUN] POST ${API_BASE}/api/principal -> ${payload}"
    return 0
  fi

  if principal_exists "$domain"; then
    log_info "测试域名已存在（跳过）：${domain}"
    return 0
  fi

  local resp http_code body
  resp="$(curl -sS -w '\n%{http_code}' -u "$AUTH_CRED" \
    -X POST "${API_BASE}/api/principal" \
    -H 'Content-Type: application/json' \
    -d "$payload")"
  http_code="${resp##*$'\n'}"
  body="${resp%$'\n'*}"

  if [[ ( "$http_code" == "200" || "$http_code" == "201" ) ]] && ! printf '%s' "$body" | grep -q '"error"'; then
    log_info "已创建测试域名：${domain}"
  else
    die "创建测试域名 ${domain} 失败（HTTP ${http_code}）：${body}"
  fi
}

ensure_mailbox() {
  local local_part="$1"
  local domain="$2"
  local desc="$3"
  local password="$4"
  local email="${local_part}@${domain}"

  # 优先在客户端生成 SHA-512 crypt 哈希存入 Stalwart（避免明文 secret 落盘）
  local stored_secret="$password"
  if command -v openssl >/dev/null 2>&1 && openssl passwd -6 -stdin >/dev/null 2>&1 <<< "$password"; then
    stored_secret="$(openssl passwd -6 -stdin <<< "$password")"
  fi

  # Stalwart v0.15 个体账号必须显式赋予 roles=["user"] 才能登录 JMAP/IMAP/SMTP
  local payload_log payload_real
  payload_log="$(printf '{"type":"individual","name":"%s","description":"%s","emails":["%s"],"roles":["user"],"secrets":["***REDACTED***"],"quota":1073741824}' \
    "$(json_escape "$email")" "$(json_escape "$desc")" "$(json_escape "$email")")"
  payload_real="$(printf '{"type":"individual","name":"%s","description":"%s","emails":["%s"],"roles":["user"],"secrets":["%s"],"quota":1073741824}' \
    "$(json_escape "$email")" "$(json_escape "$desc")" "$(json_escape "$email")" "$(json_escape "$stored_secret")")"

  if [[ "$DRY_RUN" == "true" ]]; then
    log_info "[DRY-RUN] POST ${API_BASE}/api/principal -> ${payload_log}"
    return 0
  fi

  if principal_exists "$email"; then
    log_info "测试邮箱已存在（跳过）：${email}"
    return 0
  fi

  local resp http_code body
  resp="$(curl -sS -w '\n%{http_code}' -u "$AUTH_CRED" \
    -X POST "${API_BASE}/api/principal" \
    -H 'Content-Type: application/json' \
    -d "$payload_real")"
  http_code="${resp##*$'\n'}"
  body="${resp%$'\n'*}"

  if [[ ( "$http_code" == "200" || "$http_code" == "201" ) ]] && ! printf '%s' "$body" | grep -q '"error"'; then
    log_info "已创建多域名测试邮箱：${email}（配额 1 GiB）"
  else
    die "创建测试邮箱 ${email} 失败（HTTP ${http_code}）：${body}"
  fi
}

ensure_domain "$DEMO_DOMAIN_1" "SpaceY-OS Test Domain 1"
ensure_domain "$DEMO_DOMAIN_2" "SpaceY-OS Test Domain 2"
ensure_mailbox "$DEMO_USER_1_LOCAL" "$DEMO_DOMAIN_1" "SpaceY-OS Ops Mailbox" "$DEMO_MAILBOX_PASSWORD"
ensure_mailbox "$DEMO_USER_2_LOCAL" "$DEMO_DOMAIN_2" "SpaceY-OS Hello Mailbox" "$DEMO_MAILBOX_PASSWORD"

log_info "多域名测试数据初始化完成："
log_info "  - 域名 1：${DEMO_DOMAIN_1} -> ${DEMO_USER_1_LOCAL}@${DEMO_DOMAIN_1}"
log_info "  - 域名 2：${DEMO_DOMAIN_2} -> ${DEMO_USER_2_LOCAL}@${DEMO_DOMAIN_2}"
