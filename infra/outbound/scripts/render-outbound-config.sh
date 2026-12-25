#!/usr/bin/env bash
# ==============================================================================
# SpaceY-OS Stalwart 出站中继配置渲染与安全切换脚本（T4 / EMAIL-5）
# 功能：
#   1. 根据 .env 或命令行参数在 resend_mvp / aws_ses_daily 两套模板间无缝渲染；
#   2. 默认 --dry-run 只预览渲染片段与占位符校验结果，绝不误改线上配置；
#   3. --apply 模式自动备份原 config.toml（权限 600）、替换受控区段并校验 TOML 语法；
#   4. --rollback <backup_file> 支持一键回滚到切换前快照。
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUTBOUND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TEMPLATES_DIR="${OUTBOUND_DIR}/templates"

ENV_FILE="${OUTBOUND_DIR}/.env"
PROFILE_OVERRIDE=""
PORT_OVERRIDE=""
CONFIG_PATH_OVERRIDE=""
OUTPUT_FILE=""
MODE="dry-run"
ROLLBACK_FILE=""
ALLOW_PLACEHOLDER=false

usage() {
  cat <<'EOF'
用法：
  render-outbound-config.sh [选项]

选项：
  --env-file <path>      指定环境变量文件（默认：infra/outbound/.env）
  --profile <name>       覆盖中继模板：aws_ses_daily（默认，正式推荐）| resend_mvp（已弃用归档）
  --port <587|465>       覆盖中继端口（587=STARTTLS, 465=SMTPS 隐式 TLS）
  --config-path <path>   指定 Stalwart config.toml 路径（默认读取 STALWART_CONFIG_PATH）
  --output <path>        将渲染后的 TOML 片段写入指定文件（不改动线上 config.toml）
  --allow-placeholder    仅用于本地 CI/模板自检，允许占位符（REPLACE_WITH_*）通过校验
  --dry-run              仅渲染并打印预览（默认模式，零副作用）
  --apply                备份并原子更新目标 Stalwart config.toml 的出站路由区段
  --rollback <backup>    使用指定备份文件恢复 Stalwart config.toml
  -h, --help             显示帮助信息

示例：
  # 1. 安全预览 Amazon SES 默认模板（587 STARTTLS，使用 .env.example 验证）
  bash infra/outbound/scripts/render-outbound-config.sh \
    --env-file infra/outbound/.env.example --profile aws_ses_daily --allow-placeholder --dry-run

  # 2. 安全预览 Amazon SES 模板（465 SMTPS 隐式 TLS）
  bash infra/outbound/scripts/render-outbound-config.sh \
    --env-file infra/outbound/.env.example --profile aws_ses_daily --port 465 --allow-placeholder --dry-run

  # 3. 树莓派实机切换（需先准备好 chmod 600 的 .env 并获得确认）
  sudo bash infra/outbound/scripts/render-outbound-config.sh --env-file infra/outbound/.env --apply
EOF
}

log_info()  { printf '[INFO] %s\n' "$*"; }
log_warn()  { printf '[WARN] %s\n' "$*" >&2; }
log_error() { printf '[ERROR] %s\n' "$*" >&2; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)          ENV_FILE="$2"; shift 2 ;;
    --profile)           PROFILE_OVERRIDE="$2"; shift 2 ;;
    --port)              PORT_OVERRIDE="$2"; shift 2 ;;
    --config-path)       CONFIG_PATH_OVERRIDE="$2"; shift 2 ;;
    --output)            OUTPUT_FILE="$2"; shift 2 ;;
    --allow-placeholder) ALLOW_PLACEHOLDER=true; shift ;;
    --dry-run)           MODE="dry-run"; shift ;;
    --apply)             MODE="apply"; shift ;;
    --rollback)          MODE="rollback"; ROLLBACK_FILE="$2"; shift 2 ;;
    -h|--help)           usage; exit 0 ;;
    *)
      log_error "未知参数：$1"
      usage
      exit 1
      ;;
  esac
done

# 安全加载 .env（只解析 KEY=VALUE，不执行任意 shell 代码）
load_env_file() {
  local file="$1"
  if [[ ! -f "$file" ]]; then
    log_error "环境变量文件不存在：$file"
    exit 1
  fi

  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      # 去掉首尾成对引号
      if [[ "$val" =~ ^\"(.*)\"$ ]]; then
        val="${BASH_REMATCH[1]}"
      elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
        val="${BASH_REMATCH[1]}"
      fi
      export "${key}=${val}"
    fi
  done < "$file"
}

if [[ "$MODE" == "rollback" ]]; then
  if [[ -f "$ENV_FILE" ]]; then
    load_env_file "$ENV_FILE"
  fi
  TARGET_CONFIG="${CONFIG_PATH_OVERRIDE:-${STALWART_CONFIG_PATH:-/mnt/spacey-ssd/stalwart/etc/config.toml}}"
  if [[ -z "$ROLLBACK_FILE" || ! -f "$ROLLBACK_FILE" ]]; then
    log_error "回滚失败：备份文件不存在：$ROLLBACK_FILE"
    exit 1
  fi
  cp -a "$ROLLBACK_FILE" "${TARGET_CONFIG}.rollback.tmp"
  chmod 600 "${TARGET_CONFIG}.rollback.tmp"
  mv -f "${TARGET_CONFIG}.rollback.tmp" "$TARGET_CONFIG"
  log_info "已将 ${TARGET_CONFIG} 回滚至 ${ROLLBACK_FILE}（权限 600）"
  log_info "请执行：docker restart ${STALWART_CONTAINER_NAME:-spacey-stalwart}"
  exit 0
fi

load_env_file "$ENV_FILE"

OUTBOUND_PROFILE="${PROFILE_OVERRIDE:-${OUTBOUND_PROFILE:-aws_ses_daily}}"
OUTBOUND_PORT="${PORT_OVERRIDE:-${OUTBOUND_PORT:-587}}"
TARGET_CONFIG="${CONFIG_PATH_OVERRIDE:-${STALWART_CONFIG_PATH:-/mnt/spacey-ssd/stalwart/etc/config.toml}}"

# 兼容本机 aws-ses.env 使用 AWS_SES_SMTP_PASS 命名
if [[ -z "${OUTBOUND_RELAY_SECRET:-}" && -n "${AWS_SES_SMTP_PASS:-}" ]]; then
  export OUTBOUND_RELAY_SECRET="${AWS_SES_SMTP_PASS}"
fi

case "$OUTBOUND_PORT" in
  587) OUTBOUND_TLS_IMPLICIT="false" ;;
  465) OUTBOUND_TLS_IMPLICIT="true" ;;
  *)
    log_error "OUTBOUND_PORT 仅支持 587（STARTTLS）或 465（SMTPS），当前值：${OUTBOUND_PORT}"
    exit 1
    ;;
esac

# 校验 .env 文件权限（仅 --apply 且非占位自检时强制警告/阻断）
if [[ "$MODE" == "apply" && "$ALLOW_PLACEHOLDER" == "false" ]]; then
  if command -v stat >/dev/null 2>&1; then
    ENV_PERM="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ENV_FILE" 2>/dev/null || true)"
    if [[ -n "$ENV_PERM" && "$ENV_PERM" != "600" && "$ENV_PERM" != "400" ]]; then
      log_error "安全拦截：${ENV_FILE} 当前权限为 ${ENV_PERM}，请先执行 chmod 600 ${ENV_FILE}"
      exit 1
    fi
  fi
fi

# 校验必需字段
require_non_placeholder() {
  local name="$1"
  local value="${!name:-}"
  if [[ -z "$value" ]]; then
    log_error "缺少必需变量：${name}"
    exit 1
  fi
  if [[ "$ALLOW_PLACEHOLDER" == "false" && "$value" == REPLACE_WITH_* ]]; then
    log_error "变量 ${name} 仍为模板占位符（${value}），请填写真实值后再执行"
    exit 1
  fi
}

RESEND_SMTP_HOST="${RESEND_SMTP_HOST:-smtp.resend.com}"
RESEND_SMTP_USER="${RESEND_SMTP_USER:-resend}"
AWS_SES_REGION="${AWS_SES_REGION:-us-east-1}"
AWS_SES_SMTP_HOST="${AWS_SES_SMTP_HOST:-email-smtp.${AWS_SES_REGION}.amazonaws.com}"
AWS_SES_SMTP_USER="${AWS_SES_SMTP_USER:-}"
AWS_SES_CONFIG_SET_DAILY="${AWS_SES_CONFIG_SET_DAILY:-spacey-daily}"
AWS_SES_CONFIG_SET_MARKETING="${AWS_SES_CONFIG_SET_MARKETING:-spacey-marketing}"
ENABLE_MARKETING_ROUTE="${ENABLE_MARKETING_ROUTE:-false}"
AWS_SES_MARKETING_DOMAINS="${AWS_SES_MARKETING_DOMAINS:-news.skotor.com}"
AWS_SES_MARKETING_SMTP_HOST="${AWS_SES_MARKETING_SMTP_HOST:-${AWS_SES_SMTP_HOST}}"
AWS_SES_MARKETING_SMTP_USER="${AWS_SES_MARKETING_SMTP_USER:-}"

require_non_placeholder OUTBOUND_RELAY_SECRET

TEMPLATE_FILE=""
case "$OUTBOUND_PROFILE" in
  resend_mvp)
    log_warn "resend_mvp 方案已正式弃用，SpaceY-OS 已全面切换至 aws_ses_daily（Amazon SES），请仅用于历史回归或特殊测试。"
    require_non_placeholder RESEND_SMTP_HOST
    require_non_placeholder RESEND_SMTP_USER
    TEMPLATE_FILE="${TEMPLATES_DIR}/relay-resend-mvp.toml.tmpl"
    ;;
  aws_ses_daily)
    require_non_placeholder AWS_SES_SMTP_HOST
    require_non_placeholder AWS_SES_SMTP_USER
    TEMPLATE_FILE="${TEMPLATES_DIR}/relay-aws-ses.toml.tmpl"
    ;;
  *)
    log_error "不支持的 OUTBOUND_PROFILE：${OUTBOUND_PROFILE}（正式推荐：aws_ses_daily；归档兼容：resend_mvp）"
    exit 1
    ;;
esac

if [[ ! -f "$TEMPLATE_FILE" ]]; then
  log_error "模板文件不存在：${TEMPLATE_FILE}"
  exit 1
fi

# 构造可选的阶段三营销隔离路由片段
MARKETING_NEXT_HOP_RULE=""
MARKETING_ROUTE_BLOCK=""
if [[ "$OUTBOUND_PROFILE" == "aws_ses_daily" ]]; then
  if [[ "$ENABLE_MARKETING_ROUTE" == "true" ]]; then
    require_non_placeholder AWS_SES_MARKETING_SMTP_USER
    require_non_placeholder OUTBOUND_MARKETING_RELAY_SECRET
    # 将逗号分隔的营销域名列表转换为 Stalwart 表达式数组
    IFS=',' read -r -a mkt_domains <<< "$AWS_SES_MARKETING_DOMAINS"
    expr_list=""
    for d in "${mkt_domains[@]}"; do
      d_trimmed="$(printf '%s' "$d" | tr -d '[:space:]')"
      [[ -z "$d_trimmed" ]] && continue
      if [[ -n "$expr_list" ]]; then
        expr_list+=", "
      fi
      expr_list+="'${d_trimmed}'"
    done
    MARKETING_NEXT_HOP_RULE="  { if = \"sender_domain in [${expr_list}]\", then = \"'relay-marketing'\" },"$'\n'
    MARKETING_ROUTE_BLOCK=$(cat <<EOF
# 阶段三营销隔离通道（绑定 AWS SES Configuration Set: ${AWS_SES_CONFIG_SET_MARKETING}）
[queue.route."relay-marketing"]
type = "relay"
address = "${AWS_SES_MARKETING_SMTP_HOST}"
port = ${OUTBOUND_PORT}
protocol = "smtp"
tls.implicit = ${OUTBOUND_TLS_IMPLICIT}
tls.allow-invalid-certs = false
auth.username = "${AWS_SES_MARKETING_SMTP_USER}"
auth.secret = "%{env:OUTBOUND_MARKETING_RELAY_SECRET}%"
max-connections = 4
timeout.connect = "15s"
timeout.greeting = "15s"
timeout.data = "60s"
EOF
)
    MARKETING_ROUTE_BLOCK+=$'\n'
  else
    MARKETING_ROUTE_BLOCK=$(cat <<EOF
# --- 预留：阶段三营销隔离通道（ENABLE_MARKETING_ROUTE=true 时自动展开）---
# [queue.route."relay-marketing"]
# type = "relay"
# address = "${AWS_SES_MARKETING_SMTP_HOST}"
# port = ${OUTBOUND_PORT}
# protocol = "smtp"
# tls.implicit = ${OUTBOUND_TLS_IMPLICIT}
# tls.allow-invalid-certs = false
# auth.username = "REPLACE_WITH_MARKETING_SES_SMTP_USER"
# auth.secret = "%{env:OUTBOUND_MARKETING_RELAY_SECRET}%"
EOF
)
    MARKETING_ROUTE_BLOCK+=$'\n'
  fi
fi

# 渲染模板（使用原生 Bash 参数替换，无 sed 转义坑）
RENDERED="$(cat "$TEMPLATE_FILE")"
RENDERED="${RENDERED//\{\{RESEND_SMTP_HOST\}\}/${RESEND_SMTP_HOST}}"
RENDERED="${RENDERED//\{\{RESEND_SMTP_USER\}\}/${RESEND_SMTP_USER}}"
RENDERED="${RENDERED//\{\{AWS_SES_SMTP_HOST\}\}/${AWS_SES_SMTP_HOST}}"
RENDERED="${RENDERED//\{\{AWS_SES_SMTP_USER\}\}/${AWS_SES_SMTP_USER}}"
RENDERED="${RENDERED//\{\{AWS_SES_CONFIG_SET_DAILY\}\}/${AWS_SES_CONFIG_SET_DAILY}}"
RENDERED="${RENDERED//\{\{AWS_SES_CONFIG_SET_MARKETING\}\}/${AWS_SES_CONFIG_SET_MARKETING}}"
RENDERED="${RENDERED//\{\{OUTBOUND_PORT\}\}/${OUTBOUND_PORT}}"
RENDERED="${RENDERED//\{\{OUTBOUND_TLS_IMPLICIT\}\}/${OUTBOUND_TLS_IMPLICIT}}"
RENDERED="${RENDERED//\{\{MARKETING_NEXT_HOP_RULE\}\}/${MARKETING_NEXT_HOP_RULE}}"
RENDERED="${RENDERED//\{\{MARKETING_ROUTE_BLOCK\}\}/${MARKETING_ROUTE_BLOCK}}"

# 校验无残留未渲染占位符
if printf '%s\n' "$RENDERED" | grep -qE '\{\{[A-Z0-9_]+\}\}'; then
  log_error "渲染结果存在未替换的占位符："
  printf '%s\n' "$RENDERED" | grep -E '\{\{[A-Z0-9_]+\}\}' >&2
  exit 1
fi

if [[ -n "$OUTPUT_FILE" ]]; then
  umask 077
  printf '%s\n' "$RENDERED" > "$OUTPUT_FILE"
  chmod 600 "$OUTPUT_FILE"
  log_info "已写出渲染片段至 ${OUTPUT_FILE}（权限 600）"
fi

if [[ "$MODE" == "dry-run" ]]; then
  log_info "Dry-run 预览（profile=${OUTBOUND_PROFILE}, port=${OUTBOUND_PORT}, tls.implicit=${OUTBOUND_TLS_IMPLICIT}，未修改任何线上文件）："
  printf '%s\n' "------------------------------------------------------------------------------"
  printf '%s\n' "$RENDERED"
  printf '%s\n' "------------------------------------------------------------------------------"
  exit 0
fi

# --apply 模式：原子更新目标 config.toml
if [[ ! -f "$TARGET_CONFIG" ]]; then
  log_error "目标 Stalwart 配置文件不存在：${TARGET_CONFIG}"
  exit 1
fi

BACKUP_PATH="${TARGET_CONFIG}.bak.$(date +%Y%m%d%H%M%S)"
cp -a "$TARGET_CONFIG" "$BACKUP_PATH"
chmod 600 "$BACKUP_PATH"
log_info "已创建配置备份：${BACKUP_PATH}"

TMP_OUT="${TARGET_CONFIG}.new.$$"
SNIPPET_TMP="${TARGET_CONFIG}.snippet.$$"
trap 'rm -f "$TMP_OUT" "$SNIPPET_TMP"' EXIT
umask 077
printf '%s\n' "$RENDERED" > "$SNIPPET_TMP"

if grep -q '^# BEGIN SPACEY OUTBOUND RELAY' "$TARGET_CONFIG"; then
  # 幂等替换已存在的受控区段
  awk -v snippet_file="$SNIPPET_TMP" '
    BEGIN { in_block = 0; replaced = 0 }
    /^# BEGIN SPACEY OUTBOUND RELAY/ {
      in_block = 1
      if (!replaced) {
        while ((getline line < snippet_file) > 0) print line
        close(snippet_file)
        replaced = 1
      }
      next
    }
    /^# END SPACEY OUTBOUND RELAY/ {
      in_block = 0
      next
    }
    !in_block { print }
  ' "$TARGET_CONFIG" > "$TMP_OUT"
elif grep -q '^\[queue\.outbound\]' "$TARGET_CONFIG"; then
  # 首次从 T2 初始骨架升级：替换原 [queue.outbound] 区段（直到下一个非注释顶层节）
  awk -v snippet_file="$SNIPPET_TMP" '
    BEGIN { in_outbound = 0; replaced = 0 }
    /^\[queue\.outbound\]/ {
      in_outbound = 1
      if (!replaced) {
        while ((getline line < snippet_file) > 0) print line
        close(snippet_file)
        replaced = 1
      }
      next
    }
    in_outbound && /^\[/ && !/^\[queue\.route\./ && !/^\[queue\.outbound/ {
      in_outbound = 0
    }
    !in_outbound { print }
  ' "$TARGET_CONFIG" > "$TMP_OUT"
else
  # 追加至文件末尾
  cat "$TARGET_CONFIG" > "$TMP_OUT"
  printf '\n' >> "$TMP_OUT"
  cat "$SNIPPET_TMP" >> "$TMP_OUT"
fi

chmod 600 "$TMP_OUT"
mv -f "$TMP_OUT" "$TARGET_CONFIG"
log_info "已更新 ${TARGET_CONFIG}（profile=${OUTBOUND_PROFILE}, port=${OUTBOUND_PORT}）"
log_info "下一步请确认已通过 docker-compose.outbound.yml 注入 OUTBOUND_RELAY_SECRET，并重启 Stalwart："
log_info "  docker compose -f /opt/spacey-os/infra/stalwart/docker-compose.yml -f /opt/spacey-os/infra/outbound/docker-compose.outbound.yml up -d stalwart"
log_info "如需回滚：bash ${BASH_SOURCE[0]} --rollback ${BACKUP_PATH}"
