#!/usr/bin/env bash
# ==============================================================================
# SpaceY-OS mail.skotor.com TLS 证书检查与 WireGuard 自动同步脚本（T4 / EMAIL-5）
# 背景：
#   - 线上架构由 VPS HAProxy L4 透传 993/465/587 至树莓派 5 Stalwart（10.8.0.2），
#     TLS 终结在树莓派 Stalwart 侧；当前 Let's Encrypt 证书有效期至 2027-03-21。
#   - VPS 侧 Caddy 会自动续签 mail.skotor.com 证书（到期前约 30 天），本脚本负责：
#     1) 检查源证书（Caddy）与线上端口（993/465/587）的剩余有效期；
#     2) 校验源证书与私钥配对合法性（防止半写或损坏文件覆盖线上）；
#     3) 对比 SHA-256 指纹，仅当证书更新时通过 WireGuard SSH 原子同步至树莓派（chmod 600）
#        并平滑重启/重载 Stalwart，再复核在线证书指纹。
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CERTS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

ENV_FILE="/etc/spacey/cert-sync.env"
MODE="check"
FORCE_SYNC=false
CHECK_PORTS="993,465"

usage() {
  cat <<'EOF'
用法：
  sync-mail-cert.sh [选项]

选项：
  --env-file <path>      指定环境变量文件（默认：/etc/spacey/cert-sync.env）
  --check-only           仅检查公网端点与本地证书有效期（默认模式，只读零副作用）
  --sync                 对比指纹并在证书更新后同步到树莓派 Stalwart（需在 VPS 执行）
  --force                配合 --sync，即使指纹一致也强制推送并重载
  --ports <list>         在线探测的 TLS 端口列表（默认：993,465；支持 587 STARTTLS）
  -h, --help             显示帮助信息

示例：
  # 1. 只读检查线上 mail.skotor.com:993/465 证书剩余天数
  bash infra/certs/scripts/sync-mail-cert.sh --env-file infra/certs/.env.example --check-only

  # 2. 在 VPS 上定时同步 Caddy 续签的新证书至树莓派 Stalwart
  sudo bash /opt/spacey-os/infra/certs/scripts/sync-mail-cert.sh --env-file /etc/spacey/cert-sync.env --sync
EOF
}

log_info()  { printf '[INFO] %s\n' "$*"; }
log_warn()  { printf '[WARN] %s\n' "$*" >&2; }
log_error() { printf '[ERROR] %s\n' "$*" >&2; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)   ENV_FILE="$2"; shift 2 ;;
    --check-only) MODE="check"; shift ;;
    --sync)       MODE="sync"; shift ;;
    --force)      FORCE_SYNC=true; shift ;;
    --ports)      CHECK_PORTS="$2"; shift 2 ;;
    -h|--help)    usage; exit 0 ;;
    *)
      log_error "未知参数：$1"
      usage
      exit 1
      ;;
  esac
done

load_env_file() {
  local file="$1"
  if [[ -z "$file" || "$file" == "/dev/null" ]]; then
    return 0
  fi
  if [[ ! -f "$file" ]]; then
    log_warn "未找到环境文件 ${file}，将使用内置默认值"
    return 0
  fi
  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      if [[ "$val" =~ ^\"(.*)\"$ ]]; then val="${BASH_REMATCH[1]}"; fi
      if [[ "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; fi
      export "${key}=${val}"
    fi
  done < "$file"
}

load_env_file "$ENV_FILE"

MAIL_TLS_DOMAIN="${MAIL_TLS_DOMAIN:-mail.skotor.com}"
CADDY_CERT_DIR="${CADDY_CERT_DIR:-/var/lib/caddy/.local/share/caddy/certificates/acme-v02.api.letsencrypt.org-directory/${MAIL_TLS_DOMAIN}}"
CADDY_CERT_FILE="${CADDY_CERT_FILE:-${CADDY_CERT_DIR}/${MAIL_TLS_DOMAIN}.crt}"
CADDY_KEY_FILE="${CADDY_KEY_FILE:-${CADDY_CERT_DIR}/${MAIL_TLS_DOMAIN}.key}"
PI5_WG_HOST="${PI5_WG_HOST:-10.8.0.2}"
PI5_SSH_PORT="${PI5_SSH_PORT:-22}"
PI5_SSH_USER="${PI5_SSH_USER:-kkbox}"
PI5_SSH_KEY="${PI5_SSH_KEY:-/etc/spacey/id_ed25519_cert_sync}"
PI5_CERT_DIR="${PI5_CERT_DIR:-/mnt/spacey-ssd/stalwart/etc/certs}"
PI5_CERT_FILE="${PI5_CERT_FILE:-${PI5_CERT_DIR}/${MAIL_TLS_DOMAIN}.crt}"
PI5_KEY_FILE="${PI5_KEY_FILE:-${PI5_CERT_DIR}/${MAIL_TLS_DOMAIN}.key}"
PI5_STALWART_CONTAINER="${PI5_STALWART_CONTAINER:-spacey-stalwart}"
CHECK_CONNECT_HOST="${CHECK_CONNECT_HOST:-${MAIL_TLS_DOMAIN}}"
CERT_WARN_DAYS="${CERT_WARN_DAYS:-21}"
CERT_CRIT_DAYS="${CERT_CRIT_DAYS:-10}"
ALERT_WEBHOOK_URL="${ALERT_WEBHOOK_URL:-}"

send_alert() {
  local level="$1"
  local msg="$2"
  log_warn "[ALERT/${level}] ${msg}"
  if [[ -n "$ALERT_WEBHOOK_URL" ]] && command -v curl >/dev/null 2>&1; then
    local payload
    payload="$(printf '{"source":"spacey-cert-sync","level":"%s","domain":"%s","message":"%s"}' \
      "$level" "$MAIL_TLS_DOMAIN" "$(printf '%s' "$msg" | sed 's/"/\\"/g')")"
    curl -fsS -m 10 -X POST -H 'Content-Type: application/json' -d "$payload" "$ALERT_WEBHOOK_URL" >/dev/null || \
      log_warn "发送告警 Webhook 失败（忽略，不影响主流程）"
  fi
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    log_error "缺少必需命令：$1"
    exit 1
  fi
}

# 计算证书剩余天数（兼容 GNU date 与 BSD/macOS date）
cert_remaining_days() {
  local not_after="$1"
  local exp_epoch now_epoch
  now_epoch="$(date -u +%s)"
  exp_epoch="$(date -u -d "$not_after" +%s 2>/dev/null || date -u -j -f '%b %d %T %Y %Z' "$not_after" +%s 2>/dev/null || echo 0)"
  if [[ "$exp_epoch" -le 0 ]]; then
    echo "-9999"
    return
  fi
  echo $(( (exp_epoch - now_epoch) / 86400 ))
}

check_live_port() {
  local port="$1"
  local connect_host="${CHECK_CONNECT_HOST:-${MAIL_TLS_DOMAIN}}"
  local extra_args=()
  if [[ "$port" == "587" ]]; then
    extra_args=(-starttls smtp)
  fi

  local cert_pem
  if ! cert_pem="$(echo | openssl s_client -servername "$MAIL_TLS_DOMAIN" -connect "${connect_host}:${port}" "${extra_args[@]}" 2>/dev/null | openssl x509 2>/dev/null)"; then
    log_error "无法获取 ${MAIL_TLS_DOMAIN}:${port}（connect=${connect_host}）的 TLS 证书"
    return 1
  fi

  local subject not_after fp days
  subject="$(printf '%s\n' "$cert_pem" | openssl x509 -noout -subject | sed 's/^subject=//')"
  not_after="$(printf '%s\n' "$cert_pem" | openssl x509 -noout -enddate | sed 's/^notAfter=//')"
  fp="$(printf '%s\n' "$cert_pem" | openssl x509 -noout -fingerprint -sha256 | sed 's/^.*=//')"
  days="$(cert_remaining_days "$not_after")"

  log_info "线上端点 ${MAIL_TLS_DOMAIN}:${port} (via ${connect_host}) | Subject: ${subject} | 到期: ${not_after} (剩余 ${days} 天) | SHA256: ${fp}"

  if [[ "$days" -le "$CERT_CRIT_DAYS" ]]; then
    send_alert "CRITICAL" "${MAIL_TLS_DOMAIN}:${port} 证书仅剩 ${days} 天（到期 ${not_after}）"
    return 2
  elif [[ "$days" -le "$CERT_WARN_DAYS" ]]; then
    send_alert "WARNING" "${MAIL_TLS_DOMAIN}:${port} 证书剩余 ${days} 天（到期 ${not_after}），请核查自动续签"
  fi
  return 0
}

verify_cert_key_pair() {
  local cert="$1"
  local key="$2"
  local cert_pub key_pub
  cert_pub="$(openssl x509 -in "$cert" -pubkey -noout | openssl sha256 | awk '{print $NF}')"
  key_pub="$(openssl pkey -in "$key" -pubout | openssl sha256 | awk '{print $NF}')"
  if [[ -z "$cert_pub" || "$cert_pub" != "$key_pub" ]]; then
    log_error "证书与私钥公钥指纹不匹配，已中止同步！"
    return 1
  fi
  return 0
}

require_cmd openssl

if [[ "$MODE" == "check" ]]; then
  overall_rc=0
  IFS=',' read -r -a ports_arr <<< "$CHECK_PORTS"
  for p in "${ports_arr[@]}"; do
    p_trimmed="$(printf '%s' "$p" | tr -d '[:space:]')"
    [[ -z "$p_trimmed" ]] && continue
    check_live_port "$p_trimmed" || overall_rc=$?
  done
  exit "$overall_rc"
fi

# --- MODE == "sync"（在 VPS 上执行，经 WireGuard 同步 Caddy 续签证书到树莓派）---
require_cmd ssh
require_cmd scp

# 如默认 Let's Encrypt 目录无文件，尝试自动回退 ZeroSSL 目录
if [[ ! -f "$CADDY_CERT_FILE" ]]; then
  ALT_DIR="/var/lib/caddy/.local/share/caddy/certificates/acme.zerossl.com-v2-dv90/${MAIL_TLS_DOMAIN}"
  if [[ -f "${ALT_DIR}/${MAIL_TLS_DOMAIN}.crt" && -f "${ALT_DIR}/${MAIL_TLS_DOMAIN}.key" ]]; then
    log_info "检测到 ZeroSSL 证书目录，切换源路径至 ${ALT_DIR}"
    CADDY_CERT_FILE="${ALT_DIR}/${MAIL_TLS_DOMAIN}.crt"
    CADDY_KEY_FILE="${ALT_DIR}/${MAIL_TLS_DOMAIN}.key"
  else
    log_error "未找到 Caddy 证书文件：${CADDY_CERT_FILE}"
    exit 1
  fi
fi

if [[ ! -f "$CADDY_KEY_FILE" ]]; then
  log_error "未找到 Caddy 私钥文件：${CADDY_KEY_FILE}"
  exit 1
fi

if [[ ! -f "$PI5_SSH_KEY" ]]; then
  log_error "未找到同步用 SSH 私钥：${PI5_SSH_KEY}"
  exit 1
fi

verify_cert_key_pair "$CADDY_CERT_FILE" "$CADDY_KEY_FILE"

SRC_NOT_AFTER="$(openssl x509 -in "$CADDY_CERT_FILE" -noout -enddate | sed 's/^notAfter=//')"
SRC_DAYS="$(cert_remaining_days "$SRC_NOT_AFTER")"
SRC_FP="$(openssl x509 -in "$CADDY_CERT_FILE" -noout -fingerprint -sha256 | sed 's/^.*=//')"
log_info "VPS Caddy 源证书：到期 ${SRC_NOT_AFTER}（剩余 ${SRC_DAYS} 天）| SHA256: ${SRC_FP}"

if [[ "$SRC_DAYS" -le "$CERT_CRIT_DAYS" ]]; then
  send_alert "CRITICAL" "VPS Caddy 源证书仅剩 ${SRC_DAYS} 天，请立即检查 Caddy ACME 续签日志！"
fi

SSH_OPTS=(-i "$PI5_SSH_KEY" -p "$PI5_SSH_PORT" -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new)
REMOTE_TARGET="${PI5_SSH_USER}@${PI5_WG_HOST}"

REMOTE_FP="$(ssh "${SSH_OPTS[@]}" "$REMOTE_TARGET" "if [ -f '${PI5_CERT_FILE}' ]; then openssl x509 -in '${PI5_CERT_FILE}' -noout -fingerprint -sha256 | sed 's/^.*=//'; else echo NONE; fi")"
log_info "树莓派当前证书 SHA256: ${REMOTE_FP}"

if [[ "$FORCE_SYNC" == "false" && "$SRC_FP" == "$REMOTE_FP" ]]; then
  log_info "指纹一致，无需同步。"
  exit 0
fi

log_info "检测到证书变更（或启用 --force），开始经 WireGuard 原子同步至树莓派 ${PI5_WG_HOST}..."

ssh "${SSH_OPTS[@]}" "$REMOTE_TARGET" "mkdir -p '${PI5_CERT_DIR}' && chmod 700 '${PI5_CERT_DIR}'"

scp -i "$PI5_SSH_KEY" -P "$PI5_SSH_PORT" -o BatchMode=yes -o ConnectTimeout=10 \
  "$CADDY_CERT_FILE" "${REMOTE_TARGET}:${PI5_CERT_FILE}.new"
scp -i "$PI5_SSH_KEY" -P "$PI5_SSH_PORT" -o BatchMode=yes -o ConnectTimeout=10 \
  "$CADDY_KEY_FILE" "${REMOTE_TARGET}:${PI5_KEY_FILE}.new"

ssh "${SSH_OPTS[@]}" "$REMOTE_TARGET" "set -euo pipefail
  chmod 600 '${PI5_CERT_FILE}.new' '${PI5_KEY_FILE}.new'
  c_pub=\$(openssl x509 -in '${PI5_CERT_FILE}.new' -pubkey -noout | openssl sha256 | awk '{print \$NF}')
  k_pub=\$(openssl pkey -in '${PI5_KEY_FILE}.new' -pubout | openssl sha256 | awk '{print \$NF}')
  if [ \"\$c_pub\" != \"\$k_pub\" ]; then
    rm -f '${PI5_CERT_FILE}.new' '${PI5_KEY_FILE}.new'
    echo 'Remote cert/key mismatch' >&2
    exit 1
  fi
  if [ -f '${PI5_CERT_FILE}' ]; then cp -a '${PI5_CERT_FILE}' '${PI5_CERT_FILE}.prev'; fi
  if [ -f '${PI5_KEY_FILE}' ]; then cp -a '${PI5_KEY_FILE}' '${PI5_KEY_FILE}.prev'; fi
  mv -f '${PI5_CERT_FILE}.new' '${PI5_CERT_FILE}'
  mv -f '${PI5_KEY_FILE}.new' '${PI5_KEY_FILE}'
  chmod 600 '${PI5_CERT_FILE}' '${PI5_KEY_FILE}'
  docker restart '${PI5_STALWART_CONTAINER}' >/dev/null
"

log_info "已推送新证书并重启 ${PI5_STALWART_CONTAINER}，等待 5 秒后复核线上端口..."
sleep 5
check_live_port 993
check_live_port 465
log_info "mail.skotor.com 证书同步与在线校验全部通过！"
