#!/usr/bin/env bash
# SpaceY-OS 每日异地加密备份脚本（树莓派 5 -> Cloudflare R2 via restic）
# 流程：
#   1. 文件锁防并发（flock），并注册 EXIT/INT/TERM 钩子确保任何异常都能恢复 Stalwart 运行；
#   2. PostgreSQL 一致性逻辑导出（pg_dumpall --globals-only + 按业务库 pg_dump -Fc）；
#   3. Stalwart 一致性快照（quiesce 模式下短暂停机 rsync 至本地 SSD 暂存区并立即重启，
#      期间入站邮件由 VPS Edge Spooler 缓冲队列兜底零丢信）；
#   4. 生成 backup-manifest.json 与 SHA256 校验清单；
#   5. 通过 restic AES-256 增量加密上传至 Cloudflare R2；
#   6. 按策略执行 restic forget --prune 与抽样完整性检查（restic check --read-data-subset）。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

ENV_FILE="/etc/spacey/backup/backup.env"
INIT_REPO="false"
DRY_RUN="false"
SKIP_PRUNE="false"
SKIP_CHECK="false"
NO_QUIESCE="false"
LOCK_FILE="/run/spacey-backup.lock"

usage() {
  cat <<'EOF'
用法：sudo bash infra/backup/scripts/backup-to-r2.sh [选项]

选项：
  --env-file <PATH>   指定备份配置文件（默认：/etc/spacey/backup/backup.env）
  --init-repo         若 R2 仓库尚未初始化则自动执行 restic init
  --dry-run           仅校验配置与本地暂存路径，不实际停机或向 R2 写入数据
  --no-quiesce        临时跳过 Stalwart 短暂停机（覆盖 STALWART_BACKUP_MODE=quiesce）
  --skip-prune        跳过 restic forget --prune
  --skip-check        跳过 restic check 数据抽检
  -h, --help          显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      ENV_FILE="$2"
      shift 2
      ;;
    --init-repo)
      INIT_REPO="true"
      shift
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    --no-quiesce)
      NO_QUIESCE="true"
      shift
      ;;
    --skip-prune)
      SKIP_PRUNE="true"
      shift
      ;;
    --skip-check)
      SKIP_CHECK="true"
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

require_env AWS_ACCESS_KEY_ID
require_env AWS_SECRET_ACCESS_KEY
require_env RESTIC_REPOSITORY
require_env RESTIC_PASSWORD_FILE
require_env SPACEY_DATA_ROOT
require_env BACKUP_STAGING_DIR

STALWART_CONTAINER="${STALWART_CONTAINER:-spacey-stalwart}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-spacey-postgres}"
STALWART_BACKUP_MODE="${STALWART_BACKUP_MODE:-quiesce}"
BACKUP_POSTGRES="${BACKUP_POSTGRES:-auto}"
POSTGRES_USER="${POSTGRES_USER:-spacey_root}"
BACKUP_KEEP_DAILY="${BACKUP_KEEP_DAILY:-14}"
BACKUP_KEEP_WEEKLY="${BACKUP_KEEP_WEEKLY:-8}"
BACKUP_KEEP_MONTHLY="${BACKUP_KEEP_MONTHLY:-6}"
RESTIC_CHECK_SUBSET="${RESTIC_CHECK_SUBSET:-5%}"
export RESTIC_CACHE_DIR="${RESTIC_CACHE_DIR:-/var/cache/restic}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"

if [[ "$NO_QUIESCE" == "true" ]]; then
  STALWART_BACKUP_MODE="live"
fi

if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] 配置参数校验通过："
  log_info "  - RESTIC_REPOSITORY=${RESTIC_REPOSITORY}"
  log_info "  - RESTIC_PASSWORD_FILE=${RESTIC_PASSWORD_FILE}"
  log_info "  - SPACEY_DATA_ROOT=${SPACEY_DATA_ROOT}"
  log_info "  - BACKUP_STAGING_DIR=${BACKUP_STAGING_DIR}"
  log_info "  - STALWART_BACKUP_MODE=${STALWART_BACKUP_MODE}"
  log_info "  - BACKUP_POSTGRES=${BACKUP_POSTGRES}"
  log_info "  - 保留策略：daily=${BACKUP_KEEP_DAILY}, weekly=${BACKUP_KEEP_WEEKLY}, monthly=${BACKUP_KEEP_MONTHLY}"
  exit 0
fi

require_root
require_command restic
require_command rsync
require_command docker
require_command sha256sum
require_command flock

[[ -s "$RESTIC_PASSWORD_FILE" ]] || die "未找到 Restic 加密口令文件或文件为空：${RESTIC_PASSWORD_FILE}"
PW_PERMS="$(stat -c '%a' "$RESTIC_PASSWORD_FILE" 2>/dev/null || true)"
if [[ -n "$PW_PERMS" && "$PW_PERMS" != "600" && "$PW_PERMS" != "400" ]]; then
  die "安全中止：${RESTIC_PASSWORD_FILE} 权限为 ${PW_PERMS}，请先执行 chmod 600 ${RESTIC_PASSWORD_FILE}。"
fi

# 防止定时任务与手工备份并发冲突
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  die "检测到另一个 SpaceY-OS 备份进程正在运行（锁文件：${LOCK_FILE}），本次退出。"
fi

STALWART_STOPPED_BY_SCRIPT="false"
BACKUP_SUCCEEDED="false"

cleanup_and_ensure_running() {
  local exit_code=$?
  if [[ "$STALWART_STOPPED_BY_SCRIPT" == "true" ]]; then
    log_info "保护钩子：正在确保 Stalwart 容器（${STALWART_CONTAINER}）恢复运行..."
    docker start "$STALWART_CONTAINER" >/dev/null 2>&1 || log_error "恢复启动 ${STALWART_CONTAINER} 失败，请立即人工检查！"
    STALWART_STOPPED_BY_SCRIPT="false"
  fi
  if [[ "$BACKUP_SUCCEEDED" != "true" && "$exit_code" -ne 0 ]]; then
    send_webhook_notice "failed" "SpaceY-OS R2 backup failed with exit code ${exit_code}"
  fi
}
trap cleanup_and_ensure_running EXIT INT TERM

umask 077
mkdir -p "$RESTIC_CACHE_DIR" \
         "${BACKUP_STAGING_DIR}/stalwart" \
         "${BACKUP_STAGING_DIR}/postgres" \
         "${BACKUP_STAGING_DIR}/meta"
chmod 700 "$BACKUP_STAGING_DIR"

# 1. 验证 R2 仓库连通性（必要时初始化）
if ! restic snapshots --latest 1 >/dev/null 2>&1; then
  if [[ "$INIT_REPO" == "true" ]]; then
    log_info "R2 仓库尚未初始化，正在执行 restic init..."
    restic init
  else
    die "无法访问或尚未初始化 R2 Restic 仓库（${RESTIC_REPOSITORY}）。首次运行请加 --init-repo。"
  fi
fi

START_TS="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
PG_BACKED_UP="false"
PG_DUMP_LIST=""

# 2. PostgreSQL 一致性逻辑导出
PG_RUNNING="false"
if docker inspect -f '{{.State.Running}}' "$POSTGRES_CONTAINER" 2>/dev/null | grep -qx 'true'; then
  PG_RUNNING="true"
fi

if [[ "$BACKUP_POSTGRES" == "true" && "$PG_RUNNING" != "true" ]]; then
  die "BACKUP_POSTGRES=true 但容器 ${POSTGRES_CONTAINER} 未在运行。"
fi

if [[ "$BACKUP_POSTGRES" != "false" && "$PG_RUNNING" == "true" ]]; then
  log_info "正在执行 PostgreSQL 一致性逻辑导出（容器：${POSTGRES_CONTAINER}）..."
  rm -rf "${BACKUP_STAGING_DIR}/postgres/"*

  # 导出全局角色与表空间定义
  docker exec "$POSTGRES_CONTAINER" pg_dumpall -U "$POSTGRES_USER" --globals-only \
    > "${BACKUP_STAGING_DIR}/postgres/globals.sql"
  [[ -s "${BACKUP_STAGING_DIR}/postgres/globals.sql" ]] || die "pg_dumpall --globals-only 导出为空！"

  # 按非模板业务数据库逐个执行 custom 格式压缩导出（支持 pg_restore --list 校验与按库恢复）
  mapfile -t DB_NAMES < <(
    docker exec "$POSTGRES_CONTAINER" psql -U "$POSTGRES_USER" -d postgres -Atc \
      "SELECT datname FROM pg_database WHERE datistemplate = false AND datallowconn = true ORDER BY datname;"
  )

  for db in "${DB_NAMES[@]}"; do
    [[ -n "$db" ]] || continue
    dump_file="${BACKUP_STAGING_DIR}/postgres/${db}.dump"
    log_info "  -> 导出数据库：${db}"
    docker exec "$POSTGRES_CONTAINER" pg_dump -U "$POSTGRES_USER" -Fc --no-owner --no-acl "$db" > "$dump_file"
    [[ -s "$dump_file" ]] || die "数据库 ${db} 导出为空：${dump_file}"
    PG_DUMP_LIST+="${db}.dump "
  done

  PG_BACKED_UP="true"
  log_info "PostgreSQL 逻辑导出完成：${PG_DUMP_LIST}"
else
  log_info "PostgreSQL 未启用或未运行，跳过 pg_dump（BACKUP_POSTGRES=${BACKUP_POSTGRES}）。"
fi

# 3. Stalwart 数据一致性快照（RocksDB + config.toml）
STALWART_SRC="${SPACEY_DATA_ROOT}/stalwart"
[[ -d "$STALWART_SRC" ]] || die "未找到 Stalwart 数据目录：${STALWART_SRC}"

STALWART_WAS_RUNNING="false"
if docker inspect -f '{{.State.Running}}' "$STALWART_CONTAINER" 2>/dev/null | grep -qx 'true'; then
  STALWART_WAS_RUNNING="true"
fi

if [[ "$STALWART_BACKUP_MODE" == "quiesce" && "$STALWART_WAS_RUNNING" == "true" ]]; then
  # 先热同步一次减少停机窗口时间，再停机做最终一致性增量对齐（通常仅 2-10 秒）
  log_info "正在执行 Stalwart 预热同步（在线阶段，零中断）..."
  rsync -a --delete "${STALWART_SRC}/" "${BACKUP_STAGING_DIR}/stalwart/"

  log_info "短暂停机 Stalwart 获取 RocksDB 绝对一致性快照（期间 VPS Edge Spooler 自动缓冲入站邮件）..."
  docker stop -t 15 "$STALWART_CONTAINER" >/dev/null
  STALWART_STOPPED_BY_SCRIPT="true"

  rsync -a --delete "${STALWART_SRC}/" "${BACKUP_STAGING_DIR}/stalwart/"

  log_info "一致性快照完成，立即恢复启动 Stalwart..."
  docker start "$STALWART_CONTAINER" >/dev/null
  STALWART_STOPPED_BY_SCRIPT="false"
else
  log_info "以 ${STALWART_BACKUP_MODE} 模式同步 Stalwart 目录至暂存区..."
  rsync -a --delete "${STALWART_SRC}/" "${BACKUP_STAGING_DIR}/stalwart/"
fi

# 4. 生成备份元数据清单与校验和（供季度恢复演练脚本自动校验）
SHA_FILE="${BACKUP_STAGING_DIR}/meta/checksums.sha256"
: > "$SHA_FILE"
if [[ -f "${BACKUP_STAGING_DIR}/stalwart/etc/config.toml" ]]; then
  (cd "$BACKUP_STAGING_DIR" && sha256sum "stalwart/etc/config.toml" >> "$SHA_FILE")
fi
if [[ "$PG_BACKED_UP" == "true" ]]; then
  (cd "$BACKUP_STAGING_DIR" && sha256sum postgres/*.sql postgres/*.dump >> "$SHA_FILE")
fi

STALWART_IMG="$(docker inspect -f '{{.Config.Image}}' "$STALWART_CONTAINER" 2>/dev/null || echo 'unknown')"
cat > "${BACKUP_STAGING_DIR}/meta/backup-manifest.json" <<EOF
{
  "schema_version": 1,
  "project": "SpaceY-OS",
  "host": "$(hostname 2>/dev/null || echo 'pi5')",
  "arch": "$(uname -m)",
  "started_at_utc": "${START_TS}",
  "snapshot_at_utc": "$(date -u '+%Y-%m-%dT%H:%M:%SZ')",
  "stalwart_image": "${STALWART_IMG}",
  "stalwart_backup_mode": "${STALWART_BACKUP_MODE}",
  "postgres_backed_up": ${PG_BACKED_UP}
}
EOF

# 5. 通过 restic 执行增量加密备份至 Cloudflare R2
log_info "正在通过 restic 加密上传增量快照至 Cloudflare R2..."
restic backup \
  --compression auto \
  --exclude-caches \
  --tag spacey-os \
  --tag pi5 \
  --tag daily \
  "$BACKUP_STAGING_DIR"

# 6. 清理过期快照并回收空间
if [[ "$SKIP_PRUNE" != "true" ]]; then
  log_info "正在按保留策略清理过期快照（daily=${BACKUP_KEEP_DAILY}, weekly=${BACKUP_KEEP_WEEKLY}, monthly=${BACKUP_KEEP_MONTHLY}）..."
  restic forget \
    --tag spacey-os \
    --keep-daily "$BACKUP_KEEP_DAILY" \
    --keep-weekly "$BACKUP_KEEP_WEEKLY" \
    --keep-monthly "$BACKUP_KEEP_MONTHLY" \
    --prune
fi

# 7. 仓库完整性抽样校验
if [[ "$SKIP_CHECK" != "true" ]]; then
  log_info "正在执行 R2 仓库完整性抽样校验（--read-data-subset=${RESTIC_CHECK_SUBSET}）..."
  restic check --read-data-subset="$RESTIC_CHECK_SUBSET"
fi

BACKUP_SUCCEEDED="true"
log_info "SpaceY-OS 每日异地加密备份全部完成！"
send_webhook_notice "ok" "SpaceY-OS R2 daily backup completed (postgres=${PG_BACKED_UP}, mode=${STALWART_BACKUP_MODE})"
