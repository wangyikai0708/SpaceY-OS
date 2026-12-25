#!/usr/bin/env bash
# ==============================================================================
# SpaceY-OS 阶段一（MVP）自动化前置与端到端体检脚本（T4 / EMAIL-5）
# 特性：
#   - 100% 只读无副作用，绝不改动任何线上 DNS、Hostinger 或 Stalwart 配置；
#   - 串联检查：
#       1) 多域名 DNS 巡检（调用 infra/dns/dns-check.mjs）
#       2) 出站中继端口连通性与 TLS 握手验证（Resend / AWS SES 587 STARTTLS 或 465 SMTPS）
#       3) mail.skotor.com 公网 IMAPS(993) / SMTPS(465) 证书有效期体检
#       4) 可选：VPS Edge Spooler /healthz 健康与队列状态检查
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
DNS_CLI="${REPO_ROOT}/infra/dns/dns-check.mjs"
CERT_SCRIPT="${REPO_ROOT}/infra/certs/scripts/sync-mail-cert.sh"

DOMAINS=()
CHANNEL="aws_ses_daily"
REGION="us-east-1"
DKIM_SELECTORS=""
RELAY_HOST=""
RELAY_PORT="587"
MAIL_HOST="mail.skotor.com"
SPOOLER_URL=""
SKIP_NETWORK=false

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

usage() {
  cat <<'EOF'
用法：
  verify-phase1-mvp.sh [选项]

选项：
  -d, --domain <domain>            待巡检域名（可多次指定，如 -d skotor.com -d brand2.com）
  -c, --channel <channel>          出站模式：aws_ses_daily | resend_mvp | hostinger_transition
  -r, --region <region>            AWS SES / Resend 区域（默认：us-east-1）
  -k, --dkim-selectors <s1,s2,s3>  DKIM Selector 列表
      --relay-host <host>          指定出站中继主机名（默认按 channel/region 自动推导）
      --relay-port <587|465>       指定出站中继测试端口（默认：587）
      --mail-host <host>           邮件客户端接入域名（默认：mail.skotor.com，留空跳过证书检查）
      --spooler-url <url>          可选：VPS Edge Spooler 健康检查 URL（如 https://ingest.skotor.com:8443/healthz）
      --skip-network               仅校验本地脚本与依赖完整性（离线 CI 模式）
  -h, --help                       显示帮助信息
EOF
}

record_pass() { PASS_COUNT=$((PASS_COUNT + 1)); printf '[PASS] %s\n' "$*"; }
record_warn() { WARN_COUNT=$((WARN_COUNT + 1)); printf '[WARN] %s\n' "$*"; }
record_fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); printf '[FAIL] %s\n' "$*"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    -d|--domain)         DOMAINS+=("$2"); shift 2 ;;
    -c|--channel)        CHANNEL="$2"; shift 2 ;;
    -r|--region)         REGION="$2"; shift 2 ;;
    -k|--dkim-selectors) DKIM_SELECTORS="$2"; shift 2 ;;
    --relay-host)        RELAY_HOST="$2"; shift 2 ;;
    --relay-port)        RELAY_PORT="$2"; shift 2 ;;
    --mail-host)         MAIL_HOST="$2"; shift 2 ;;
    --spooler-url)       SPOOLER_URL="$2"; shift 2 ;;
    --skip-network)      SKIP_NETWORK=true; shift ;;
    -h|--help)           usage; exit 0 ;;
    *)
      printf '[ERROR] 未知参数：%s\n' "$1" >&2
      usage
      exit 1
      ;;
  esac
done

if [[ -z "$RELAY_HOST" ]]; then
  case "$CHANNEL" in
    resend_mvp)           RELAY_HOST="smtp.resend.com" ;;
    aws_ses_daily)        RELAY_HOST="email-smtp.${REGION}.amazonaws.com" ;;
    hostinger_transition) RELAY_HOST="smtp.hostinger.com" ;;
    *)
      printf '[ERROR] 不支持的 channel：%s\n' "$CHANNEL" >&2
      exit 1
      ;;
  esac
fi

printf '==============================================================================\n'
printf 'SpaceY-OS 阶段一（MVP）自动化验收体检\n'
printf '模式：%s | 区域：%s | 中继：%s:%s\n' "$CHANNEL" "$REGION" "$RELAY_HOST" "$RELAY_PORT"
printf '==============================================================================\n'

# 1. 本地工具与依赖检查
if command -v node >/dev/null 2>&1 && [[ -f "$DNS_CLI" ]]; then
  record_pass "本地 Node.js 与 DNS 巡检 CLI 就绪 ($(node --version))"
else
  record_fail "缺少 node 或 ${DNS_CLI}"
fi

if [[ "$SKIP_NETWORK" == "true" ]]; then
  record_pass "已启用 --skip-network 离线模式，跳过网络探测"
  printf '%s\n' '------------------------------------------------------------------------------'
  printf '汇总：PASS=%d | WARN=%d | FAIL=%d\n' "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT"
  [[ "$FAIL_COUNT" -eq 0 ]]
  exit $?
fi

# 2. 多域名 DNS 自动化巡检
if [[ ${#DOMAINS[@]} -eq 0 ]]; then
  record_warn "未通过 --domain 指定域名，跳过 DNS 巡检"
else
  for d in "${DOMAINS[@]}"; do
    dns_args=(--domain "$d" --channel "$CHANNEL" --region "$REGION" --no-color)
    if [[ -n "$DKIM_SELECTORS" ]]; then
      dns_args+=(--dkim-selectors "$DKIM_SELECTORS")
    fi
    set +e
    node "$DNS_CLI" "${dns_args[@]}"
    rc=$?
    set -e
    if [[ "$rc" -eq 0 ]]; then
      record_pass "域名 ${d} DNS 巡检无红灯阻断"
    else
      record_fail "域名 ${d} DNS 巡检存在红灯项（exit=${rc}），请按上方建议补齐记录"
    fi
  done
fi

# 3. 出站中继端口连通性与 TLS 证书握手检查（只做 TLS 握手，不发送任何邮件）
if command -v openssl >/dev/null 2>&1; then
  tls_args=(-servername "$RELAY_HOST" -connect "${RELAY_HOST}:${RELAY_PORT}")
  if [[ "$RELAY_PORT" == "587" ]]; then
    tls_args+=(-starttls smtp)
  fi
  if printf 'QUIT\r\n' | timeout 10 openssl s_client "${tls_args[@]}" >/dev/null 2>&1; then
    record_pass "出站中继 ${RELAY_HOST}:${RELAY_PORT} TCP 连通与 TLS 握手成功"
  else
    record_fail "无法完成出站中继 ${RELAY_HOST}:${RELAY_PORT} TLS 握手（请检查防火墙/网络或改试 465/587）"
  fi
else
  record_warn "本机未安装 openssl，跳过中继 TLS 握手检查"
fi

# 4. mail.skotor.com 客户端入口证书检查
if [[ -n "$MAIL_HOST" ]]; then
  if [[ -f "$CERT_SCRIPT" ]] && command -v openssl >/dev/null 2>&1; then
    set +e
    MAIL_TLS_DOMAIN="$MAIL_HOST" bash "$CERT_SCRIPT" --env-file /dev/null --check-only --ports 993,465
    cert_rc=$?
    set -e
    if [[ "$cert_rc" -eq 0 ]]; then
      record_pass "${MAIL_HOST} (993/465) TLS 证书健康检查通过"
    else
      record_fail "${MAIL_HOST} (993/465) TLS 证书检查异常（exit=${cert_rc}）"
    fi
  else
    record_warn "缺少 openssl 或 ${CERT_SCRIPT}，跳过 ${MAIL_HOST} 证书检查"
  fi
fi

# 5. 可选：VPS Edge Spooler 健康与队列状态检查
if [[ -n "$SPOOLER_URL" ]]; then
  if command -v curl >/dev/null 2>&1; then
    if resp="$(curl -fsS -m 10 "$SPOOLER_URL" 2>/dev/null)"; then
      record_pass "VPS Edge Spooler 健康检查通过：${resp}"
    else
      record_fail "无法访问 VPS Edge Spooler 健康接口：${SPOOLER_URL}"
    fi
  else
    record_warn "本机未安装 curl，跳过 Edge Spooler 健康检查"
  fi
fi

printf '==============================================================================\n'
printf '汇总：PASS=%d | WARN=%d | FAIL=%d\n' "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT"
printf '人工端到端验收步骤（Gmail/QQ 入站、mail-tester.com >= 9/10、5 分钟断网补投）\n'
printf '请按 infra/acceptance/phase1-mvp-checklist.md 逐项执行并记录结果。\n'
printf '==============================================================================\n'

[[ "$FAIL_COUNT" -eq 0 ]]
