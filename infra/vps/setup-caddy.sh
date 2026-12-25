#!/usr/bin/env bash
# SpaceY-OS VPS Caddy 自动 HTTPS 反向代理安装与配置脚本（幂等，适配 1C2G 内存约束）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=../scripts/common.sh
source "${INFRA_DIR}/scripts/common.sh"

ENV_FILE="${INFRA_DIR}/.env"
TEMPLATE_FILE="${SCRIPT_DIR}/templates/Caddyfile.tmpl"
TARGET_CADDYFILE="/etc/caddy/Caddyfile"
RENDER_ONLY=""
SKIP_RELOAD="false"

usage() {
  cat <<'EOF'
用法：sudo bash infra/vps/setup-caddy.sh [选项]

选项：
  --env <路径>              指定 .env 配置文件路径（默认：infra/.env）
  --render-only <输出路径>  仅渲染 Caddyfile 到指定文件（不安装软件、不修改系统服务）
  --skip-reload             仅写入并校验 Caddyfile，不立即启动/重载 Caddy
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
    --render-only)
      [[ $# -ge 2 ]] || die "--render-only 需要指定输出文件路径"
      RENDER_ONLY="$2"
      shift 2
      ;;
    --skip-reload)
      SKIP_RELOAD="true"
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

load_env_file "$ENV_FILE"

export VPS_PUBLIC_IP="${VPS_PUBLIC_IP:-179.253.247.151}"
export WG_PI5_IP="${WG_PI5_IP:-10.8.0.2}"
export CADDY_HTTP_PORT="${CADDY_HTTP_PORT:-80}"
export CADDY_HTTPS_PORT="${CADDY_HTTPS_PORT:-443}"
export PI5_WEB_PORT="${PI5_WEB_PORT:-3000}"
export EDGE_SPOOLER_PORT="${EDGE_SPOOLER_PORT:-8085}"

require_var "ACME_EMAIL"
require_var "MAIL_WEB_DOMAIN"
require_var "EDGE_INGEST_DOMAIN"

validate_ipv4 "VPS_PUBLIC_IP" "$VPS_PUBLIC_IP"
validate_ipv4 "WG_PI5_IP" "$WG_PI5_IP"
validate_port "CADDY_HTTP_PORT" "$CADDY_HTTP_PORT"
validate_port "CADDY_HTTPS_PORT" "$CADDY_HTTPS_PORT"
validate_port "PI5_WEB_PORT" "$PI5_WEB_PORT"
validate_port "EDGE_SPOOLER_PORT" "$EDGE_SPOOLER_PORT"

if [[ -n "$RENDER_ONLY" ]]; then
  mkdir -p "$(dirname "$RENDER_ONLY")"
  render_template "$TEMPLATE_FILE" "$RENDER_ONLY" 644
  log_info "已完成干跑渲染：${RENDER_ONLY}"
  exit 0
fi

require_root

# 1. 从官方源安装 Caddy（幂等）
if ! command -v caddy >/dev/null 2>&1; then
  log_info "从官方源安装 Caddy..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gpg

  install -d -m 0755 /usr/share/keyrings
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  chmod 0644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg

  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    -o /etc/apt/sources.list.d/caddy-stable.list
  chmod 0644 /etc/apt/sources.list.d/caddy-stable.list

  apt-get update -qq
  apt-get install -y -qq caddy
else
  log_info "Caddy 已安装：$(caddy version)"
fi

# 2. 准备日志目录
mkdir -p /var/log/caddy
if id -u caddy >/dev/null 2>&1; then
  chown -R caddy:caddy /var/log/caddy
fi
chmod 750 /var/log/caddy

# 3. 为 1C2G VPS 配置 Caddy 内存约束与日志目录写权限（Go 软内存限制 + systemd cgroup 上限）
log_info "配置 Caddy systemd 内存保护（GOMEMLIMIT=100MiB, MemoryMax=150M）..."
mkdir -p /etc/systemd/system/caddy.service.d
cat > /etc/systemd/system/caddy.service.d/memory.conf <<'EOF'
[Service]
Environment="GOMEMLIMIT=100MiB"
MemoryHigh=96M
MemoryMax=150M
ReadWritePaths=/var/log/caddy
EOF
systemctl daemon-reload

# 4. 渲染并校验 Caddyfile（校验失败自动回滚）
mkdir -p /etc/caddy
BACKUP_FILE=""
if [[ -f "$TARGET_CADDYFILE" ]]; then
  BACKUP_FILE="${TARGET_CADDYFILE}.bak.$(date +%s)"
  cp -a "$TARGET_CADDYFILE" "$BACKUP_FILE"
fi

render_template "$TEMPLATE_FILE" "$TARGET_CADDYFILE" 644

if ! caddy validate --config "$TARGET_CADDYFILE"; then
  log_error "Caddyfile 语法校验失败，正在回滚..."
  if [[ -n "$BACKUP_FILE" && -f "$BACKUP_FILE" ]]; then
    mv -f "$BACKUP_FILE" "$TARGET_CADDYFILE"
  fi
  die "Caddyfile 校验失败，已回滚，请检查 ${ENV_FILE} 中的域名配置。"
fi
rm -f "${BACKUP_FILE:-}"
# 防止 root 执行 caddy validate 创建 root 属主日志文件
if id -u caddy >/dev/null 2>&1; then
  chown -R caddy:caddy /var/log/caddy
fi
log_info "Caddyfile 语法校验通过：${TARGET_CADDYFILE}"

# 5. 启用并重启 Caddy（使用 restart 确保 systemd drop-in 内存保护与写路径立即生效）
if [[ "$SKIP_RELOAD" == "true" ]]; then
  log_warn "已按参数 --skip-reload 跳过服务启动/重启。"
else
  systemctl enable caddy >/dev/null
  systemctl restart caddy
  log_info "Caddy 服务已启动并就绪（HTTP=${CADDY_HTTP_PORT}, HTTPS=${CADDY_HTTPS_PORT}）。"
fi
