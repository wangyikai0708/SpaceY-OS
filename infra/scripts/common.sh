#!/usr/bin/env bash
# SpaceY-OS 基础设施脚本公共函数库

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

# 安全加载 .env 文件（仅读取 KEY=VALUE 行，不执行任意命令）
load_env_file() {
  local env_file="$1"
  [[ -f "$env_file" ]] || die "未找到环境配置文件：${env_file}（可参考 infra/.env.example 创建并设置 chmod 600）。"

  # 权限安全检查：在 Linux 宿主机上提醒或拒绝过宽权限
  if [[ "$(uname -s)" == "Linux" ]]; then
    local perms
    perms="$(stat -c '%a' "$env_file" 2>/dev/null || true)"
    if [[ -n "$perms" && "$perms" != "600" && "$perms" != "400" ]]; then
      log_warn "环境文件 ${env_file} 当前权限为 ${perms}，建议立即收紧为 600：chmod 600 ${env_file}"
    fi
  fi

  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    # 去除行尾 CR（兼容 CRLF）与首尾空白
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
      else
        # 去除行内未加引号的尾部注释与尾部空格
        val="${val%%[[:space:]]#*}"
        val="${val%"${val##*[![:space:]]}"}"
      fi
      export "${key}=${val}"
    else
      log_warn "忽略无法解析的环境配置行：${line}"
    fi
  done < "$env_file"
}

require_var() {
  local name="$1"
  local val="${!name:-}"
  if [[ -z "$val" ]]; then
    die "缺少必填环境变量：${name}，请在 .env 中配置。"
  fi
  if [[ "$val" == REPLACE_WITH_* || "$val" == *"CHANGE_ME"* ]]; then
    die "环境变量 ${name} 仍为占位符（${val}），请替换为真实值。"
  fi
}

validate_port() {
  local name="$1"
  local port="$2"
  if ! [[ "$port" =~ ^[0-9]+$ ]] || (( port < 1 || port > 65535 )); then
    die "环境变量 ${name} 的端口值无效：${port}（有效范围 1-65535）。"
  fi
}

validate_ipv4() {
  local name="$1"
  local ip="$2"
  if ! [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    die "环境变量 ${name} 的 IPv4 地址格式无效：${ip}"
  fi
  local IFS='.'
  local -a octets
  read -r -a octets <<< "$ip"
  local o
  for o in "${octets[@]}"; do
    if (( 10#$o < 0 || 10#$o > 255 )); then
      die "环境变量 ${name} 的 IPv4 地址段越界：${ip}"
    fi
  done
}

validate_wg_key() {
  local name="$1"
  local key="$2"
  # WireGuard Curve25519 密钥为 32 字节 Base64 编码（44 字符，以 '=' 结尾）
  if ! [[ "$key" =~ ^[A-Za-z0-9+/]{43}=$ ]]; then
    die "环境变量 ${name} 不是合法的 WireGuard Base64 密钥格式（应为 44 位且以 = 结尾）。"
  fi
}

# 安全替换模板中的 {{VAR_NAME}} 占位符（避免 sed 分隔符与特殊字符转义风险）
render_template() {
  local template_file="$1"
  local output_file="$2"
  local mode="${3:-644}"

  [[ -f "$template_file" ]] || die "未找到模板文件：${template_file}"

  local content
  content="$(<"$template_file")"

  # 关闭 Bash 5.2+ 的 patsub_replacement，避免替换值中的 '&' 被意外展开
  local restore_patsub="false"
  if shopt -q patsub_replacement 2>/dev/null; then
    shopt -u patsub_replacement
    restore_patsub="true"
  fi

  # 扫描所有 {{VAR}} 占位符并替换为对应环境变量值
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

  local tmp_file
  tmp_file="$(mktemp "${output_file}.tmp.XXXXXX")"
  chmod "$mode" "$tmp_file"
  printf '%s\n' "$content" > "$tmp_file"
  mv -f "$tmp_file" "$output_file"
  chmod "$mode" "$output_file"
}

# 检查指定用户是否存在合法 SSH 公钥（防止关闭密码登录导致锁死）
has_ssh_authorized_keys() {
  local target_user="$1"
  local home_dir
  if [[ "$target_user" == "root" ]]; then
    home_dir="/root"
  else
    home_dir="$(getent passwd "$target_user" | cut -d: -f6 || true)"
  fi
  [[ -n "$home_dir" ]] || return 1

  local auth_file="${home_dir}/.ssh/authorized_keys"
  [[ -s "$auth_file" ]] || return 1
  grep -Eq '^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-)' "$auth_file"
}

# 幂等写入 SSH 加固配置并在 reload 前执行 sshd -t 校验
apply_ssh_hardening() {
  local ssh_port="$1"
  local permit_root_login="${2:-prohibit-password}"
  local check_user="${3:-root}"
  local force_hardening="${4:-false}"

  if [[ "$force_hardening" != "true" ]]; then
    local key_found="false"
    if has_ssh_authorized_keys "$check_user"; then
      key_found="true"
    elif [[ -n "${SUDO_USER:-}" ]] && has_ssh_authorized_keys "${SUDO_USER}"; then
      key_found="true"
    elif has_ssh_authorized_keys "root"; then
      key_found="true"
    fi

    if [[ "$key_found" != "true" ]]; then
      die "安全保护触发：未在 ${check_user}（或当前 sudo 用户/root）的 ~/.ssh/authorized_keys 中检测到有效 SSH 公钥！为防止锁死服务器，已中止关闭密码登录。请先部署 SSH 公钥，或确认已配置其他登录方式后使用 --force-ssh-hardening 重试。"
    fi
  fi

  local dropin_dir="/etc/ssh/sshd_config.d"
  local dropin_file="${dropin_dir}/99-spacey-hardening.conf"
  mkdir -p "$dropin_dir"

  local backup_file=""
  if [[ -f "$dropin_file" ]]; then
    backup_file="${dropin_file}.bak.$(date +%s)"
    cp -a "$dropin_file" "$backup_file"
  fi

  cat > "$dropin_file" <<EOF
# SpaceY-OS SSH 安全基线（自动生成，幂等覆盖）
Port ${ssh_port}
PasswordAuthentication no
KbdInteractiveAuthentication no
ChallengeResponseAuthentication no
PubkeyAuthentication yes
PermitRootLogin ${permit_root_login}
PermitEmptyPasswords no
MaxAuthTries 4
LoginGraceTime 30
ClientAliveInterval 300
ClientAliveCountMax 2
X11Forwarding no
AllowAgentForwarding no
EOF
  chmod 600 "$dropin_file"

  # 校验配置合法性，失败则自动回滚
  mkdir -p /run/sshd
  if ! sshd -t; then
    log_error "sshd -t 语法校验失败，正在回滚 SSH 加固配置..."
    if [[ -n "$backup_file" && -f "$backup_file" ]]; then
      mv -f "$backup_file" "$dropin_file"
    else
      rm -f "$dropin_file"
    fi
    die "SSH 配置校验失败，已回滚，未重启 SSH 服务。"
  fi
  rm -f "${backup_file:-}"

  # 兼容 Ubuntu 22.10+/24.04 的 ssh.socket 端口绑定
  if systemctl is-active --quiet ssh.socket 2>/dev/null; then
    if [[ "$ssh_port" != "22" ]]; then
      log_info "检测到 systemd ssh.socket，正在配置自定义监听端口 ${ssh_port}..."
      mkdir -p /etc/systemd/system/ssh.socket.d
      cat > /etc/systemd/system/ssh.socket.d/override.conf <<EOF
[Socket]
ListenStream=
ListenStream=${ssh_port}
EOF
      systemctl daemon-reload
      systemctl restart ssh.socket
    else
      systemctl reload-or-restart ssh.service 2>/dev/null || systemctl restart ssh.socket
    fi
  elif systemctl list-unit-files ssh.service >/dev/null 2>&1; then
    systemctl reload-or-restart ssh.service
  elif systemctl list-unit-files sshd.service >/dev/null 2>&1; then
    systemctl reload-or-restart sshd.service
  else
    log_warn "未检测到标准 ssh/sshd systemd 服务，请手动重启 SSH 服务。"
  fi

  log_info "SSH 安全基线已生效（Port=${ssh_port}，已禁用密码登录，仅允许公钥登录）。"
}
