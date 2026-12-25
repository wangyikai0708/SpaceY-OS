#!/usr/bin/env bash
# SpaceY-OS 每日备份与季度恢复演练定时任务安装脚本（systemd timer 或 cron）
# 支持 --render-only <DIR> 干跑渲染校验（无需 root 与 systemd）。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TEMPLATE_DIR="${BACKUP_DIR}/templates"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

ENV_FILE="/etc/spacey/backup/backup.env"
SCHEDULER="systemd"
RENDER_ONLY="false"
RENDER_DIR=""
INSTALL_PACKAGES="true"
ENABLE_QUARTERLY_DRILL="true"
ENABLE_TIMERS="true"

usage() {
  cat <<'EOF'
用法：sudo bash infra/backup/scripts/install-backup-schedule.sh [选项]

选项：
  --env-file <PATH>       备份配置文件路径（默认：/etc/spacey/backup/backup.env）
  --scheduler <MODE>      调度方式：systemd（默认）或 cron
  --render-only <DIR>     仅校验并渲染全部定时模板到指定目录，不修改宿主机
  --no-install-pkg        跳过自动 apt 安装 restic / rsync
  --no-quarterly-drill    不启用季度自动恢复演练定时器（仅启用每日备份）
  --no-enable             仅安装 restic/rsync 与 unit 文件，暂不 enable/start 定时器（待填入 R2 凭据后手动启用）
  -h, --help              显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      ENV_FILE="$2"
      shift 2
      ;;
    --scheduler)
      SCHEDULER="$2"
      shift 2
      ;;
    --render-only)
      RENDER_ONLY="true"
      RENDER_DIR="$2"
      shift 2
      ;;
    --no-install-pkg)
      INSTALL_PACKAGES="false"
      shift
      ;;
    --no-quarterly-drill)
      ENABLE_QUARTERLY_DRILL="false"
      shift
      ;;
    --no-enable)
      ENABLE_TIMERS="false"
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

case "$SCHEDULER" in
  systemd|cron) ;;
  *) die "--scheduler 仅支持 systemd 或 cron，当前值：${SCHEDULER}" ;;
esac

load_env_file "$ENV_FILE"

export BACKUP_SCRIPT_PATH="${SCRIPT_DIR}/backup-to-r2.sh"
export DRILL_SCRIPT_PATH="${SCRIPT_DIR}/drill-restore.sh"
export BACKUP_ENV_PATH="$ENV_FILE"
export BACKUP_ON_CALENDAR="${BACKUP_ON_CALENDAR:-*-*-* 03:30:00}"
export DRILL_ON_CALENDAR="${DRILL_ON_CALENDAR:-*-01,04,07,10-01 04:30:00}"

if [[ "$RENDER_ONLY" == "true" ]]; then
  [[ -n "$RENDER_DIR" ]] || die "--render-only 必须指定输出目录。"
  mkdir -p "$RENDER_DIR"
  render_template "${TEMPLATE_DIR}/spacey-backup.service.tmpl" "${RENDER_DIR}/spacey-backup.service" 644
  render_template "${TEMPLATE_DIR}/spacey-backup.timer.tmpl" "${RENDER_DIR}/spacey-backup.timer" 644
  render_template "${TEMPLATE_DIR}/spacey-restore-drill.service.tmpl" "${RENDER_DIR}/spacey-restore-drill.service" 644
  render_template "${TEMPLATE_DIR}/spacey-restore-drill.timer.tmpl" "${RENDER_DIR}/spacey-restore-drill.timer" 644
  render_template "${TEMPLATE_DIR}/spacey-backup.cron.tmpl" "${RENDER_DIR}/spacey-backup.cron" 644

  if grep -rnE '\{\{[A-Za-z_][A-Za-z0-9_]*\}\}' "$RENDER_DIR"; then
    die "渲染输出存在未替换占位符，请检查模板。"
  fi
  log_info "干跑渲染全部备份调度模板成功：${RENDER_DIR}"
  exit 0
fi

require_root

if [[ "$INSTALL_PACKAGES" == "true" ]]; then
  if ! command -v restic >/dev/null 2>&1 || ! command -v rsync >/dev/null 2>&1; then
    log_info "正在通过 apt 安装 restic 与 rsync（ARM64 原生包）..."
    apt-get update -qq
    apt-get install -y -qq restic rsync
  fi
fi

require_command restic
require_command rsync

chmod 755 "$BACKUP_SCRIPT_PATH" "$DRILL_SCRIPT_PATH"
chmod 600 "$ENV_FILE"

if [[ "$SCHEDULER" == "systemd" ]]; then
  render_template "${TEMPLATE_DIR}/spacey-backup.service.tmpl" /etc/systemd/system/spacey-backup.service 644
  render_template "${TEMPLATE_DIR}/spacey-backup.timer.tmpl" /etc/systemd/system/spacey-backup.timer 644
  render_template "${TEMPLATE_DIR}/spacey-restore-drill.service.tmpl" /etc/systemd/system/spacey-restore-drill.service 644
  render_template "${TEMPLATE_DIR}/spacey-restore-drill.timer.tmpl" /etc/systemd/system/spacey-restore-drill.timer 644

  systemctl daemon-reload
  if [[ "$ENABLE_TIMERS" == "true" ]]; then
    systemctl enable --now spacey-backup.timer
    if [[ "$ENABLE_QUARTERLY_DRILL" == "true" ]]; then
      systemctl enable --now spacey-restore-drill.timer
    fi
    log_info "已启用 systemd 定时备份："
    systemctl list-timers --no-pager 'spacey-*' || true
  else
    log_info "已安装 systemd 备份单元与定时器（按 --no-enable 暂未启用）："
    log_info "  - /etc/systemd/system/spacey-backup.{service,timer}"
    log_info "  - /etc/systemd/system/spacey-restore-drill.{service,timer}"
    log_info "填入 R2 凭据并初始化仓库后，执行以下命令启用："
    log_info "  sudo systemctl enable --now spacey-backup.timer spacey-restore-drill.timer"
  fi
else
  render_template "${TEMPLATE_DIR}/spacey-backup.cron.tmpl" /etc/cron.d/spacey-backup 644
  chown root:root /etc/cron.d/spacey-backup
  log_info "已安装 cron 定时备份任务：/etc/cron.d/spacey-backup"
fi

log_info "下一步：执行首次初始化并运行一次完整备份验证："
log_info "  sudo bash ${BACKUP_SCRIPT_PATH} --env-file ${ENV_FILE} --init-repo"
