#!/usr/bin/env bash
# SpaceY-OS 树莓派 5（ARM64）Stalwart Mail Server + PostgreSQL 16 幂等部署脚本
# 功能：
#   1. 校验 ARM64 架构、Docker/Compose、POSIX 文件系统（拒绝 exfat）与 .env 安全配置；
#   2. 渲染 config.toml（支持 --render-only 干跑校验，已存在配置自动备份）；
#   3. 配置 net.ipv4.ip_nonlocal_bind=1 与 docker.service WireGuard 启动顺序，防止重启竞态；
#   4. 拉起 ARM64 容器栈并等待健康检查就绪。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STALWART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

ENV_FILE="${STALWART_DIR}/.env"
TEMPLATE_FILE="${STALWART_DIR}/templates/config.toml.tmpl"
RENDER_ONLY="false"
RENDER_OUT=""
FORCE_OVERWRITE_CONFIG="false"
WITH_MAIL_CLIENTS="false"
SKIP_PULL="false"

usage() {
  cat <<'EOF'
用法：sudo bash infra/stalwart/scripts/deploy-stalwart.sh [选项]

选项：
  --env-file <PATH>         指定环境配置文件（默认：infra/stalwart/.env）
  --render-only <OUT_PATH>  仅校验参数并渲染 config.toml 到指定路径，不修改宿主机或启动容器
  --force-config            强制使用模板覆盖已存在的 ${SPACEY_DATA_ROOT}/stalwart/etc/config.toml（自动备份旧文件）
  --with-mail-clients       叠加 docker-compose.mail-clients.yml（开放 WireGuard 侧 993/465）
  --skip-pull               跳过 docker compose pull（离线或本地缓存场景）
  -h, --help                显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      ENV_FILE="$2"
      shift 2
      ;;
    --render-only)
      RENDER_ONLY="true"
      RENDER_OUT="$2"
      shift 2
      ;;
    --force-config)
      FORCE_OVERWRITE_CONFIG="true"
      shift
      ;;
    --with-mail-clients)
      WITH_MAIL_CLIENTS="true"
      shift
      ;;
    --skip-pull)
      SKIP_PULL="true"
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

# 基础参数校验
require_env SPACEY_DATA_ROOT
require_env WG_PI5_IP
require_ipv4 WG_PI5_IP
require_port STALWART_SMTP_PORT
require_port STALWART_HTTP_PORT
require_env STALWART_HOSTNAME
require_env STALWART_ADMIN_USER
require_env STALWART_ADMIN_SECRET_HASH
require_positive_int STALWART_MAX_MESSAGE_SIZE
require_positive_int RATE_LIMIT_USER_HOURLY
require_positive_int RATE_LIMIT_USER_DAILY
require_positive_int RATE_LIMIT_DOMAIN_HOURLY
require_positive_int RATE_LIMIT_DOMAIN_DAILY

# 安全防线：严禁将内部端口绑定为 0.0.0.0 或开启 25 端口
if [[ "$WG_PI5_IP" == "0.0.0.0" ]]; then
  die "安全禁止：WG_PI5_IP 严禁设为 0.0.0.0，必须为 WireGuard 内网 IP（如 10.8.0.2）。"
fi
if [[ "$STALWART_SMTP_PORT" == "25" ]]; then
  die "架构约束：禁止在树莓派开放 25 端口，请保持内部 SMTP 端口为 2525。"
fi

# 校验管理员密码哈希格式（防止误填明文密码）
if [[ ! "$STALWART_ADMIN_SECRET_HASH" =~ ^\$(6|5|2[aby]|argon2id)\$ ]]; then
  die "STALWART_ADMIN_SECRET_HASH 格式无效（必须为 \$6\$... / \$2b\$... / \$argon2id\$... 哈希，严禁填写明文密码）。请运行 bash infra/stalwart/scripts/gen-secrets.sh 生成。"
fi

# 若启用了 postgres profile，校验数据库密码非占位符
if [[ ",${COMPOSE_PROFILES:-}," == *",postgres,"* ]]; then
  require_env POSTGRES_PASSWORD
  require_env BFF_DB_PASSWORD
  require_env LISTMONK_DB_PASSWORD
  require_env STALWART_DB_PASSWORD
fi

export STALWART_LOG_LEVEL="${STALWART_LOG_LEVEL:-info}"

if [[ "$RENDER_ONLY" == "true" ]]; then
  [[ -n "$RENDER_OUT" ]] || die "--render-only 必须指定输出文件路径。"
  render_template "$TEMPLATE_FILE" "$RENDER_OUT" 600
  if grep -qE '\{\{[A-Za-z_][A-Za-z0-9_]*\}\}' "$RENDER_OUT"; then
    die "渲染结果存在未替换占位符，请检查模板与环境变量：${RENDER_OUT}"
  fi
  log_info "干跑渲染成功：${RENDER_OUT}（权限 600，无残留占位符）。"
  exit 0
fi

require_root
require_command docker

# 1. 架构检查（提示非 aarch64 环境）
ARCH="$(uname -m)"
if [[ "$ARCH" != "aarch64" && "$ARCH" != "arm64" ]]; then
  log_warn "当前宿主机架构为 ${ARCH}（预期树莓派 5 为 aarch64）；镜像同样支持多架构，继续部署。"
else
  log_info "宿主机架构校验通过：${ARCH}（ARM64 原生）。"
fi

# 2. Docker Compose v2 检查
if ! docker compose version >/dev/null 2>&1; then
  die "未检测到 docker compose 插件，请先运行 T1 的 infra/pi5/init-pi5.sh 安装 Docker。"
fi

# 3. 检查数据根目录所在文件系统（严禁 exfat/vfat/ntfs）
check_posix_filesystem "$SPACEY_DATA_ROOT"

# 4. 配置 sysctl ip_nonlocal_bind 与 docker.service WireGuard 启动顺序，防止冷启动绑定 10.8.0.2 竞态失败
log_info "配置 net.ipv4.ip_nonlocal_bind=1 以防止树莓派冷启动时 WireGuard 尚未就绪导致容器绑定失败..."
cat > /etc/sysctl.d/99-spacey-nonlocal-bind.conf <<'EOF'
# 允许 Docker 在 wg0 尚未完全拉起时绑定 WireGuard 内网 IP（如 10.8.0.2）
net.ipv4.ip_nonlocal_bind = 1
EOF
sysctl -q -p /etc/sysctl.d/99-spacey-nonlocal-bind.conf

if systemctl list-unit-files docker.service >/dev/null 2>&1; then
  mkdir -p /etc/systemd/system/docker.service.d
  cat > /etc/systemd/system/docker.service.d/10-spacey-wireguard.conf <<EOF
[Unit]
After=wg-quick@wg0.service
Wants=wg-quick@wg0.service
RequiresMountsFor=${SPACEY_DATA_ROOT}
EOF
  systemctl daemon-reload
fi

# 5. 准备持久化目录与配置文件
STALWART_ETC_DIR="${SPACEY_DATA_ROOT}/stalwart/etc"
STALWART_DATA_DIR="${SPACEY_DATA_ROOT}/stalwart/data"
STALWART_CONFIG="${STALWART_ETC_DIR}/config.toml"
PG_DATA_DIR="${SPACEY_DATA_ROOT}/postgres"

mkdir -p "$STALWART_ETC_DIR" "$STALWART_DATA_DIR" "$PG_DATA_DIR"
chmod 750 "${SPACEY_DATA_ROOT}/stalwart" "$STALWART_ETC_DIR"

if [[ -f "$STALWART_CONFIG" && "$FORCE_OVERWRITE_CONFIG" != "true" ]]; then
  log_info "检测到已存在的 Stalwart 配置：${STALWART_CONFIG}（保持原样；如需用模板重新生成请加 --force-config）。"
else
  if [[ -f "$STALWART_CONFIG" ]]; then
    BACKUP_CFG="${STALWART_CONFIG}.bak.$(date +%Y%m%d%H%M%S)"
    cp -a "$STALWART_CONFIG" "$BACKUP_CFG"
    chmod 600 "$BACKUP_CFG"
    log_info "已备份现有配置至：${BACKUP_CFG}"
  fi
  render_template "$TEMPLATE_FILE" "$STALWART_CONFIG" 600
  log_info "已渲染 Stalwart 初始配置：${STALWART_CONFIG}（权限 600）。"
fi

# 6. 组装 docker compose 命令并启动服务
COMPOSE_ARGS=(--env-file "$ENV_FILE" -f "${STALWART_DIR}/docker-compose.yml")
if [[ "$WITH_MAIL_CLIENTS" == "true" ]]; then
  COMPOSE_ARGS+=(-f "${STALWART_DIR}/docker-compose.mail-clients.yml")
fi

log_info "校验 Docker Compose 配置语法..."
docker compose "${COMPOSE_ARGS[@]}" config -q

if [[ "$SKIP_PULL" != "true" ]]; then
  log_info "拉取 ARM64 官方镜像..."
  docker compose "${COMPOSE_ARGS[@]}" pull
fi

log_info "启动 Stalwart 核心邮件栈（COMPOSE_PROFILES=${COMPOSE_PROFILES:-<none>}）..."
docker compose "${COMPOSE_ARGS[@]}" up -d --remove-orphans

# 7. 等待 Stalwart 就绪（最多 60 秒）
log_info "等待 Stalwart HTTP/JMAP（127.0.0.1:${STALWART_HTTP_PORT}）就绪..."
READY="false"
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${STALWART_HTTP_PORT}/healthz/ready" >/dev/null 2>&1 \
     || curl -fsS "http://127.0.0.1:${STALWART_HTTP_PORT}/.well-known/jmap" >/dev/null 2>&1; then
    READY="true"
    break
  fi
  sleep 2
done

if [[ "$READY" != "true" ]]; then
  log_error "等待 Stalwart 启动超时，最近 40 行日志如下："
  docker logs --tail 40 spacey-stalwart >&2 || true
  die "Stalwart 未在预期时间内就绪，请排查上述日志。"
fi

log_info "Stalwart 核心邮件栈部署成功！"
docker compose "${COMPOSE_ARGS[@]}" ps
log_info "下一步："
log_info "  1. 初始化测试域名与多域名邮箱：bash infra/stalwart/scripts/bootstrap-demo.sh"
log_info "  2. 执行全项自动化验收：sudo bash infra/stalwart/scripts/verify-stalwart.sh"
