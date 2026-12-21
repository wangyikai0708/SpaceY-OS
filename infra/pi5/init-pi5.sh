#!/usr/bin/env bash
# SpaceY-OS 树莓派 5（ARM64）安全基线与 Docker / Docker Compose 环境初始化脚本（幂等）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=../scripts/common.sh
source "${INFRA_DIR}/scripts/common.sh"

ENV_FILE="${INFRA_DIR}/.env"
SKIP_SSH="false"
FORCE_SSH_HARDENING="false"
SKIP_DOCKER="false"
ALLOW_NON_ARM64="false"

usage() {
  cat <<'EOF'
用法：sudo bash infra/pi5/init-pi5.sh [选项]

选项：
  --env <路径>              指定 .env 配置文件路径（默认：infra/.env）
  --skip-ssh                跳过 SSH 加固（仅执行环境检查、UFW 与 Docker 安装）
  --force-ssh-hardening     跳过 authorized_keys 检测强制关闭密码登录（慎用）
  --skip-docker             跳过 Docker / Docker Compose 安装与配置
  --allow-non-arm64         允许在非 aarch64 架构上运行（仅用于测试）
  -h, --help                显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env)
      [[ $# -ge 2 ]] || die "--env 需要指定文件路径"
      ENV_FILE="$2"
      shift 2
      ;;
    --skip-ssh)
      SKIP_SSH="true"
      shift
      ;;
    --force-ssh-hardening)
      FORCE_SSH_HARDENING="true"
      shift
      ;;
    --skip-docker)
      SKIP_DOCKER="true"
      shift
      ;;
    --allow-non-arm64)
      ALLOW_NON_ARM64="true"
      shift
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

require_root
load_env_file "$ENV_FILE"

PI5_SSH_PORT="${PI5_SSH_PORT:-22}"
PI5_ADMIN_USER="${PI5_ADMIN_USER:-${SUDO_USER:-pi}}"
PI5_LAN_CIDR="${PI5_LAN_CIDR:-192.168.0.0/16}"
WG_VPS_IP="${WG_VPS_IP:-10.8.0.1}"
PI5_WEB_PORT="${PI5_WEB_PORT:-3000}"
STALWART_SMTP_PORT="${STALWART_SMTP_PORT:-2525}"
STALWART_ADMIN_PORT="${STALWART_ADMIN_PORT:-8080}"
TIMEZONE="${TIMEZONE:-Asia/Shanghai}"
PI5_SSH_PERMIT_ROOT="${PI5_SSH_PERMIT_ROOT:-no}"

validate_port "PI5_SSH_PORT" "$PI5_SSH_PORT"
validate_ipv4 "WG_VPS_IP" "$WG_VPS_IP"
validate_port "PI5_WEB_PORT" "$PI5_WEB_PORT"
validate_port "STALWART_SMTP_PORT" "$STALWART_SMTP_PORT"
validate_port "STALWART_ADMIN_PORT" "$STALWART_ADMIN_PORT"

# 1. 硬件与架构检查（树莓派 5 ARM64 / 8GB RAM / 256GB SSD）
ARCH="$(uname -m)"
if [[ "$ARCH" != "aarch64" && "$ARCH" != "arm64" ]]; then
  if [[ "$ALLOW_NON_ARM64" == "true" ]]; then
    log_warn "当前架构为 ${ARCH}（非 aarch64），因指定 --allow-non-arm64 继续执行。"
  else
    die "架构校验失败：期望 aarch64（树莓派 5 64 位系统），当前为 ${ARCH}。请确认已刷写 64-bit OS，或使用 --allow-non-arm64 跳过。"
  fi
else
  log_info "架构校验通过：${ARCH}（ARM64）。"
fi

TOTAL_MEM_MB="$(awk '/MemTotal/ { printf "%d", $2/1024 }' /proc/meminfo 2>/dev/null || echo 0)"
FREE_DISK_GB="$(df -BG --output=avail / | tail -n 1 | tr -dc '0-9' || echo 0)"
log_info "硬件资源检测：总内存 ${TOTAL_MEM_MB} MB，根分区可用磁盘 ${FREE_DISK_GB} GB。"
if (( TOTAL_MEM_MB > 0 && TOTAL_MEM_MB < 3500 )); then
  log_warn "检测到内存低于 4GB（当前 ${TOTAL_MEM_MB} MB），请确认设备为树莓派 5（8GB）。"
fi
if (( FREE_DISK_GB > 0 && FREE_DISK_GB < 20 )); then
  log_warn "根分区可用空间低于 20GB（当前 ${FREE_DISK_GB} GB），建议确认系统已挂载至 256GB SSD。"
fi

# 2. 基础系统工具与时区
export DEBIAN_FRONTEND=noninteractive
log_info "更新软件源并安装基础运维工具..."
apt-get update -qq
apt-get install -y -qq \
  ufw \
  curl \
  ca-certificates \
  gnupg \
  lsb-release \
  iproute2 \
  iputils-ping \
  jq \
  chrony \
  util-linux \
  unattended-upgrades

if command -v timedatectl >/dev/null 2>&1; then
  timedatectl set-timezone "$TIMEZONE" || log_warn "设置时区 ${TIMEZONE} 失败，请手动检查。"
fi

# 3. Docker Engine & Docker Compose v2（ARM64 官方源，幂等）
install_docker_arm64() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    log_info "Docker 与 Docker Compose v2 已就绪：$(docker --version) | $(docker compose version)"
  else
    log_info "安装 Docker Engine 与 Docker Compose 插件（ARM64）..."
    # shellcheck disable=SC1091
    source /etc/os-release
    local distro_id="${ID:-debian}"
    local codename="${VERSION_CODENAME:-bookworm}"
    local docker_repo_distro="debian"
    if [[ "$distro_id" == "ubuntu" ]]; then
      docker_repo_distro="ubuntu"
    fi
    local dpkg_arch
    dpkg_arch="$(dpkg --print-architecture)"

    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/${docker_repo_distro}/gpg" \
      -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc

    cat > /etc/apt/sources.list.d/docker.list <<EOF
deb [arch=${dpkg_arch} signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${docker_repo_distro} ${codename} stable
EOF
    apt-get update -qq
    apt-get install -y -qq \
      docker-ce \
      docker-ce-cli \
      containerd.io \
      docker-buildx-plugin \
      docker-compose-plugin
  fi

  # 配置 Docker 日志轮转，避免容器日志写满 SSD
  mkdir -p /etc/docker
  local daemon_json="/etc/docker/daemon.json"
  local tmp_daemon
  tmp_daemon="$(mktemp /etc/docker/.daemon.json.tmp.XXXXXX)"
  cat > "$tmp_daemon" <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "10m",
    "max-file": "3"
  },
  "live-restore": true
}
EOF

  local docker_cfg_changed="false"
  if [[ ! -f "$daemon_json" ]]; then
    mv -f "$tmp_daemon" "$daemon_json"
    chmod 644 "$daemon_json"
    docker_cfg_changed="true"
    log_info "已写入 Docker 日志轮转配置：${daemon_json}"
  elif cmp -s "$tmp_daemon" "$daemon_json"; then
    rm -f "$tmp_daemon"
    log_info "Docker daemon.json 已符合基线规范。"
  else
    rm -f "$tmp_daemon"
    log_warn "检测到已存在自定义 ${daemon_json}，为避免覆盖现有配置已保留原文件，请确认已配置日志轮转。"
  fi

  systemctl enable --now docker >/dev/null
  if [[ "$docker_cfg_changed" == "true" ]]; then
    systemctl restart docker
  fi

  # 将管理用户加入 docker 组（便于免 sudo 运维）
  if id -u "$PI5_ADMIN_USER" >/dev/null 2>&1 && [[ "$PI5_ADMIN_USER" != "root" ]]; then
    if ! id -nG "$PI5_ADMIN_USER" | grep -qw docker; then
      usermod -aG docker "$PI5_ADMIN_USER"
      log_info "已将用户 ${PI5_ADMIN_USER} 加入 docker 组（重新登录后生效）。"
    fi
  fi

  # 环境自检
  local docker_arch
  docker_arch="$(docker info --format '{{.Architecture}}' 2>/dev/null || echo 'unknown')"
  log_info "Docker 环境检查通过：Engine Architecture=${docker_arch}，$(docker compose version)"
}

if [[ "$SKIP_DOCKER" == "true" ]]; then
  log_warn "已按参数 --skip-docker 跳过 Docker 安装与检查。"
else
  install_docker_arm64
fi

# 4. 树莓派 UFW 防火墙基线（仅放行家庭局域网 SSH + WireGuard 隧道内指定服务端口）
log_info "配置树莓派 UFW 防火墙规则..."
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null

# 放行配置的局域网段 SSH
ufw allow from "$PI5_LAN_CIDR" to any port "$PI5_SSH_PORT" proto tcp comment 'SpaceY Pi5 LAN SSH' >/dev/null

# 自动探测当前活跃的局域网接口网段并放行 SSH（防止用户局域网是 10.x/172.16.x 被意外阻断）
while IFS= read -r lan_cidr; do
  [[ -n "$lan_cidr" ]] || continue
  if [[ "$lan_cidr" != "$PI5_LAN_CIDR" ]]; then
    ufw allow from "$lan_cidr" to any port "$PI5_SSH_PORT" proto tcp comment 'SpaceY Pi5 Detected LAN SSH' >/dev/null
  fi
done < <(ip -4 route show scope link 2>/dev/null | awk '!/wg0/ && !/docker/ && !/br-/ && !/veth/ { print $1 }' | sort -u)

# 仅允许通过 WireGuard（wg0）来自 VPS Hub（10.8.0.1）访问内部服务端口
ufw allow in on wg0 from "${WG_VPS_IP}/32" to any port "$PI5_SSH_PORT" proto tcp comment 'SpaceY WG SSH from VPS' >/dev/null
ufw allow in on wg0 from "${WG_VPS_IP}/32" to any port "$STALWART_SMTP_PORT" proto tcp comment 'SpaceY Stalwart Internal SMTP' >/dev/null
ufw allow in on wg0 from "${WG_VPS_IP}/32" to any port "$PI5_WEB_PORT" proto tcp comment 'SpaceY Web UI/BFF from Caddy' >/dev/null
ufw allow in on wg0 from "${WG_VPS_IP}/32" to any port "$STALWART_ADMIN_PORT" proto tcp comment 'SpaceY Stalwart Admin/JMAP' >/dev/null

ufw --force enable >/dev/null
ufw status verbose

# 5. SSH 安全加固
if [[ "$SKIP_SSH" == "true" ]]; then
  log_warn "已按参数 --skip-ssh 跳过 SSH 加固。"
else
  apply_ssh_hardening "$PI5_SSH_PORT" "$PI5_SSH_PERMIT_ROOT" "$PI5_ADMIN_USER" "$FORCE_SSH_HARDENING"
fi

log_info "树莓派 5 安全基线与 Docker（ARM64）初始化完成！下一步请执行：sudo bash infra/pi5/setup-wireguard-client.sh"
