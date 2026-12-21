#!/usr/bin/env bash
# SpaceY-OS Stalwart 模块公共函数库（与 T1 infra/scripts/common.sh 风格保持一致）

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

# 安全加载 .env 文件（仅解析 KEY=VALUE，不执行任意 shell 表达式）
load_env_file() {
  local env_file="$1"
  [[ -f "$env_file" ]] || die "未找到环境配置文件：${env_file}（可参考同目录 .env.example 创建并设置 chmod 600）。"

  if [[ "$(uname -s)" == "Linux" ]]; then
    local perms
    perms="$(stat -c '%a' "$env_file" 2>/dev/null || true)"
    if [[ -n "$perms" && "$perms" != "600" && "$perms" != "400" ]]; then
      log_warn "环境文件 ${env_file} 当前权限为 ${perms}，建议立即收紧为 600：chmod 600 ${env_file}"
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
      # 去除成对单引号或双引号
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
    die "缺少必需环境变量：${name}（请在 .env 中配置）。"
  fi
  if [[ "$val" == REPLACE_WITH_* ]]; then
    die "环境变量 ${name} 仍为模板占位符（${val}），请替换为真实值。"
  fi
}

require_positive_int() {
  local name="$1"
  local val="${!name-}"
  if [[ ! "$val" =~ ^[1-9][0-9]*$ ]]; then
    die "环境变量 ${name} 必须为正整数，当前值：${val:-<empty>}"
  fi
}

require_port() {
  local name="$1"
  local val="${!name-}"
  if [[ ! "$val" =~ ^[0-9]+$ ]] || (( val < 1 || val > 65535 )); then
    die "环境变量 ${name} 不是合法端口（1-65535），当前值：${val:-<empty>}"
  fi
}

require_ipv4() {
  local name="$1"
  local val="${!name-}"
  if [[ ! "$val" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    die "环境变量 ${name} 不是合法 IPv4 地址，当前值：${val:-<empty>}"
  fi
}

# 安全替换模板中的 {{VAR_NAME}} 占位符（禁用 patsub_replacement，避免 '&' 与 '$' 展开问题）
render_template() {
  local template_file="$1"
  local output_file="$2"
  local mode="${3:-600}"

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

# 校验目录所在文件系统为 POSIX 原生文件系统（拒绝 exfat/vfat/ntfs，防止 RocksDB/PostgreSQL 锁失败）
check_posix_filesystem() {
  local target_dir="$1"
  if [[ "$(uname -s)" != "Linux" ]]; then
    return 0
  fi

  local check_path="$target_dir"
  while [[ ! -e "$check_path" && "$check_path" != "/" ]]; do
    check_path="$(dirname "$check_path")"
  done

  local fstype
  fstype="$(df -T "$check_path" 2>/dev/null | awk 'NR==2 {print $2}' || true)"
  if [[ -z "$fstype" ]]; then
    log_warn "无法自动识别 ${check_path} 的文件系统类型，请人工确认其为 ext4/xfs/btrfs。"
    return 0
  fi

  case "$fstype" in
    exfat|vfat|msdos|ntfs|fuseblk|fat32)
      die "检测到 ${target_dir}（挂载点文件系统：${fstype}）不支持 Linux 权限与 POSIX 文件锁！RocksDB 与 PostgreSQL 无法在 ${fstype} 上安全运行。请先运行 infra/stalwart/scripts/prepare-ssd.sh 将 NVMe SSD 格式化为 ext4 并挂载至 /mnt/spacey-ssd。"
      ;;
    *)
      log_info "数据目录文件系统检查通过：${check_path}（${fstype}）。"
      ;;
  esac
}
