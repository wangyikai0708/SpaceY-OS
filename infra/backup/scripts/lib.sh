#!/usr/bin/env bash
# SpaceY-OS 异地加密备份模块公共函数库

# shellcheck disable=SC2034
set -euo pipefail

log_info() {
  printf '[INFO]  %s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

log_warn() {
  printf '[WARN]  %s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2
}

log_error() {
  printf '[ERROR] %s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2
}

die() {
  log_error "$*"
  exit 1
}

require_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    die "请使用 root 权限运行本脚本（例如：sudo bash $0 ...）。"
  fi
}

require_command() {
  local cmd="$1"
  command -v "$cmd" >/dev/null 2>&1 || die "缺少依赖命令：${cmd}，请先安装后再重试。"
}

load_env_file() {
  local env_file="$1"
  [[ -f "$env_file" ]] || die "未找到环境配置文件：${env_file}（请参考 infra/backup/.env.example 创建并 chmod 600）。"

  if [[ "$(uname -s)" == "Linux" ]]; then
    local perms
    perms="$(stat -c '%a' "$env_file" 2>/dev/null || true)"
    if [[ -n "$perms" && "$perms" != "600" && "$perms" != "400" ]]; then
      log_warn "备份配置文件 ${env_file} 当前权限为 ${perms}，建议立即收紧为 600：chmod 600 ${env_file}"
    fi
  fi

  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*$ ]] && continue
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      if [[ "$val" =~ ^\"(.*)\"$ ]]; then
        val="${BASH_REMATCH[1]}"
      elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
        val="${BASH_REMATCH[1]}"
      fi
      export "${key}=${val}"
    fi
  done < "$env_file"
}

require_env() {
  local name="$1"
  local val="${!name-}"
  if [[ -z "$val" ]]; then
    die "缺少必需环境变量：${name}。"
  fi
  if [[ "$val" == *REPLACE_WITH_* ]]; then
    die "环境变量 ${name} 仍包含模板占位符（${val}），请替换为真实配置。"
  fi
}

render_template() {
  local template_file="$1"
  local output_file="$2"
  local mode="${3:-644}"

  [[ -f "$template_file" ]] || die "未找到模板文件：${template_file}"

  local content
  content="$(<"$template_file")"

  local restore_patsub="false"
  if shopt -q patsub_replacement 2>/dev/null; then
    shopt -u patsub_replacement
    restore_patsub="true"
  fi

  local placeholder var_name var_val
  while [[ "$content" =~ \{\{([A-Za-z_][A-Za-z0-9_]*)\}\} ]]; do
    placeholder="${BASH_REMATCH[0]}"
    var_name="${BASH_REMATCH[1]}"
    var_val="${!var_name-}"
    content="${content//"$placeholder"/"$var_val"}"
  done

  if [[ "$restore_patsub" == "true" ]]; then
    shopt -s patsub_replacement
  fi

  mkdir -p "$(dirname "$output_file")"
  local tmp_file
  tmp_file="$(mktemp "${output_file}.tmp.XXXXXX")"
  chmod "$mode" "$tmp_file"
  printf '%s\n' "$content" > "$tmp_file"
  mv -f "$tmp_file" "$output_file"
  chmod "$mode" "$output_file"
}

send_webhook_notice() {
  local status="$1"
  local summary="$2"
  if [[ -z "${BACKUP_WEBHOOK_URL:-}" ]]; then
    return 0
  fi
  if ! command -v curl >/dev/null 2>&1; then
    return 0
  fi
  local host_name
  host_name="$(hostname 2>/dev/null || echo 'pi5')"
  local payload
  payload="$(printf '{"service":"spacey-os-backup","host":"%s","status":"%s","message":"%s","timestamp":"%s"}' \
    "$host_name" "$status" "${summary//\"/\\\"}" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')")"
  curl -fsS -m 10 -X POST "$BACKUP_WEBHOOK_URL" \
    -H 'Content-Type: application/json' \
    -d "$payload" >/dev/null 2>&1 || log_warn "发送备份 Webhook 告警失败（不影响备份主流程）。"
}
