#!/usr/bin/env bash
# SpaceY-OS 季度备份恢复演练与完整性校验脚本（无侵入隔离校验）
# 作用：
#   1. 对 Cloudflare R2 上的 restic 仓库执行全量元数据检查（restic check）；
#   2. 将指定快照（默认 latest）恢复至独立隔离的临时目录（绝不触碰线上生产目录）；
#   3. 校验 backup-manifest.json、SHA256 校验和、Stalwart config.toml 与 RocksDB 关键文件；
#   4. 校验 PostgreSQL 逻辑导出文件的 pg_restore --list 结构完整性；
#   5. 输出可归档的季度演练报告并在结束后自动清理临时目录（除非指定 --keep-temp）。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

ENV_FILE="/etc/spacey/backup/backup.env"
SNAPSHOT_ID="latest"
KEEP_TEMP="false"
DRY_RUN="false"

usage() {
  cat <<'EOF'
用法：sudo bash infra/backup/scripts/drill-restore.sh [选项]

选项：
  --env-file <PATH>     指定备份配置文件（默认：/etc/spacey/backup/backup.env）
  --snapshot <ID>       要恢复演练的快照 ID（默认：latest）
  --keep-temp           演练完成后保留临时恢复目录供人工抽查（默认自动清理）
  --dry-run             仅校验配置与目标演练参数，不实际拉取 R2 数据
  -h, --help            显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      ENV_FILE="$2"
      shift 2
      ;;
    --snapshot)
      SNAPSHOT_ID="$2"
      shift 2
      ;;
    --keep-temp)
      KEEP_TEMP="true"
      shift
      ;;
    --dry-run)
      DRY_RUN="true"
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
require_env BACKUP_STAGING_DIR

DRILL_TEMP_ROOT="${DRILL_TEMP_ROOT:-/mnt/spacey-ssd/restore-drills}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-spacey-postgres}"
export RESTIC_CACHE_DIR="${RESTIC_CACHE_DIR:-/var/cache/restic}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"

if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] 季度恢复演练参数校验通过："
  log_info "  - RESTIC_REPOSITORY=${RESTIC_REPOSITORY}"
  log_info "  - SNAPSHOT_ID=${SNAPSHOT_ID}"
  log_info "  - DRILL_TEMP_ROOT=${DRILL_TEMP_ROOT}"
  log_info "  - KEEP_TEMP=${KEEP_TEMP}"
  exit 0
fi

require_root
require_command restic
require_command sha256sum
[[ -s "$RESTIC_PASSWORD_FILE" ]] || die "未找到 Restic 加密口令文件：${RESTIC_PASSWORD_FILE}"

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$*"
}

warn() {
  WARN_COUNT=$((WARN_COUNT + 1))
  printf '[WARN] %s\n' "$*"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[FAIL] %s\n' "$*"
}

umask 077
mkdir -p "$DRILL_TEMP_ROOT"
chmod 700 "$DRILL_TEMP_ROOT"
RESTORE_DIR="$(mktemp -d "${DRILL_TEMP_ROOT}/drill-$(date +%Y%m%d-%H%M%S)-XXXXXX")"

cleanup() {
  if [[ "$KEEP_TEMP" != "true" && -d "$RESTORE_DIR" ]]; then
    log_info "正在清理临时恢复目录：${RESTORE_DIR}"
    rm -rf "$RESTORE_DIR"
  elif [[ -d "$RESTORE_DIR" ]]; then
    log_info "已按 --keep-temp 保留临时恢复目录供人工抽查：${RESTORE_DIR}"
  fi
}
trap cleanup EXIT INT TERM

log_info "=== SpaceY-OS 季度备份恢复演练开始（快照：${SNAPSHOT_ID}）==="
log_info "隔离恢复目录：${RESTORE_DIR}"

# 1. R2 仓库完整性检查
if restic check; then
  pass "Restic R2 仓库元数据与索引完整性检查通过"
else
  fail "Restic R2 仓库 check 失败！"
fi

# 2. 列出近期快照并执行隔离恢复
restic snapshots --tag spacey-os --latest 5 || true
if restic restore "$SNAPSHOT_ID" --tag spacey-os --target "$RESTORE_DIR"; then
  pass "快照 ${SNAPSHOT_ID} 已成功解密恢复至隔离临时目录"
else
  die "从 R2 恢复快照 ${SNAPSHOT_ID} 失败！"
fi

# restic restore 会保留备份时的绝对路径层级（去掉前导 /）
REL_STAGING="${BACKUP_STAGING_DIR#/}"
RESTORED_ROOT="${RESTORE_DIR}/${REL_STAGING}"
if [[ ! -d "$RESTORED_ROOT" ]]; then
  # 回退：查找包含 meta/backup-manifest.json 的目录
  MANIFEST_FOUND="$(find "$RESTORE_DIR" -maxdepth 5 -path '*/meta/backup-manifest.json' | head -n 1 || true)"
  if [[ -n "$MANIFEST_FOUND" ]]; then
    RESTORED_ROOT="$(cd "$(dirname "$MANIFEST_FOUND")/.." && pwd)"
  fi
fi

if [[ -d "$RESTORED_ROOT" ]]; then
  pass "定位恢复根目录成功：${RESTORED_ROOT}"
else
  fail "未在恢复目录中找到预期结构（${REL_STAGING}）"
fi

# 3. 校验 backup-manifest.json 与 SHA256 清单
if [[ -s "${RESTORED_ROOT}/meta/backup-manifest.json" ]]; then
  pass "backup-manifest.json 存在且非空"
  cat "${RESTORED_ROOT}/meta/backup-manifest.json"
else
  fail "缺少 meta/backup-manifest.json"
fi

if [[ -s "${RESTORED_ROOT}/meta/checksums.sha256" ]]; then
  if (cd "$RESTORED_ROOT" && sha256sum -c "meta/checksums.sha256"); then
    pass "SHA256 关键文件完整性校验全部通过"
  else
    fail "SHA256 关键文件校验存在不匹配！"
  fi
else
  warn "未找到 checksums.sha256（可能是旧版本快照）"
fi

# 4. 校验 Stalwart 关键配置与 RocksDB 数据文件
STALWART_CFG="${RESTORED_ROOT}/stalwart/etc/config.toml"
if [[ -s "$STALWART_CFG" ]] && grep -q '\[server\.listener\."smtp-internal"\]' "$STALWART_CFG"; then
  pass "Stalwart config.toml 恢复完整且包含核心监听器定义"
else
  fail "Stalwart config.toml 缺失或内容异常：${STALWART_CFG}"
fi

if [[ -f "${RESTORED_ROOT}/stalwart/data/CURRENT" ]] || find "${RESTORED_ROOT}/stalwart/data" -maxdepth 3 -name 'CURRENT' | grep -q .; then
  pass "Stalwart RocksDB 数据文件（CURRENT）完整存在"
else
  warn "未在 stalwart/data 检测到 RocksDB CURRENT 文件（若使用 PostgreSQL 存储后端或首次空库可忽略）"
fi

# 5. 校验 PostgreSQL 逻辑导出文件可读性
shopt -s nullglob
PG_DUMPS=("${RESTORED_ROOT}/postgres/"*.dump)
shopt -u nullglob

if (( ${#PG_DUMPS[@]} > 0 )); then
  for dump in "${PG_DUMPS[@]}"; do
    dump_name="$(basename "$dump")"
    if command -v pg_restore >/dev/null 2>&1; then
      if pg_restore --list "$dump" >/dev/null 2>&1; then
        pass "PostgreSQL 导出文件校验通过（pg_restore --list）：${dump_name}"
      else
        fail "PostgreSQL 导出文件损坏或无法解析：${dump_name}"
      fi
    elif command -v docker >/dev/null 2>&1 && docker inspect -f '{{.State.Running}}' "$POSTGRES_CONTAINER" 2>/dev/null | grep -qx 'true'; then
      if docker exec -i "$POSTGRES_CONTAINER" pg_restore --list < "$dump" >/dev/null 2>&1; then
        pass "PostgreSQL 导出文件容器内校验通过（pg_restore --list）：${dump_name}"
      else
        fail "PostgreSQL 导出文件损坏或无法解析：${dump_name}"
      fi
    else
      warn "宿主机无 pg_restore 且 ${POSTGRES_CONTAINER} 未运行，仅确认 ${dump_name} 非空（$(wc -c < "$dump") bytes）"
    fi
  done
else
  warn "该快照未包含 PostgreSQL .dump 文件（若未启用 postgres profile 可忽略）"
fi

echo
printf '=== 季度恢复演练汇总：PASS=%d | WARN=%d | FAIL=%d ===\n' "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT"
if (( FAIL_COUNT > 0 )); then
  send_webhook_notice "failed" "SpaceY-OS quarterly restore drill FAILED (PASS=${PASS_COUNT}, FAIL=${FAIL_COUNT})"
  exit 1
fi
send_webhook_notice "ok" "SpaceY-OS quarterly restore drill PASSED (PASS=${PASS_COUNT}, WARN=${WARN_COUNT})"
