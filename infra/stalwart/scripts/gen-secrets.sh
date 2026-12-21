#!/usr/bin/env bash
# SpaceY-OS Stalwart + PostgreSQL + Restic 强随机密钥生成脚本
# 特点：
#   - 全程 umask 077 + chmod 600，产物写入已被 .gitignore 忽略的 infra/stalwart/secrets/
#   - 幂等防覆盖保护：默认存在文件时拒绝覆盖，需显式 --force
#   - 自动生成 Stalwart fallback-admin 所需的 SHA-512 crypt 哈希（$6$...）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STALWART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

OUT_DIR="${STALWART_DIR}/secrets"
FORCE="false"

usage() {
  cat <<'EOF'
用法：bash infra/stalwart/scripts/gen-secrets.sh [选项]

选项：
  --out-dir <DIR>   密钥输出目录（默认：infra/stalwart/secrets）
  --force           覆盖已存在的密钥文件（谨慎使用，会轮换现有密码）
  -h, --help        显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out-dir)
      OUT_DIR="$2"
      shift 2
      ;;
    --force)
      FORCE="true"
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

require_command openssl

# 检查 openssl passwd -6 可用性（回退 python3 crypt/hashlib 或提示）
generate_sha512_hash() {
  local plain="$1"
  if openssl passwd -6 -stdin >/dev/null 2>&1 <<< "$plain"; then
    openssl passwd -6 -stdin <<< "$plain"
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$plain" <<'PY'
import sys
try:
    import crypt
    print(crypt.crypt(sys.argv[1], crypt.mksalt(crypt.METHOD_SHA512)))
except Exception:
    sys.exit(1)
PY
  else
    die "当前环境不支持 openssl passwd -6，请在 Linux/树莓派上安装新版 openssl 后重试。"
  fi
}

rand_secret() {
  # 生成仅含字母与数字的 32 位高熵密码，避免 URI/TOML/Shell 转义干扰
  openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 32
}

umask 077
mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"

SECRETS_FILE="${OUT_DIR}/stalwart.secrets.env"
RESTIC_PASS_FILE="${OUT_DIR}/restic-password"

if [[ -f "$SECRETS_FILE" && "$FORCE" != "true" ]]; then
  die "密钥文件已存在：${SECRETS_FILE}。为防止误覆盖生产凭据已中止；如确认要轮换请加 --force。"
fi

# 检查目标文件未被 Git 跟踪
if command -v git >/dev/null 2>&1 && git -C "$STALWART_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  if ! git -C "$STALWART_DIR" check-ignore -q "$SECRETS_FILE" 2>/dev/null; then
    log_warn "警告：${SECRETS_FILE} 未被 .gitignore 忽略，请切勿将其 git add/commit！"
  fi
fi

ADMIN_PASS="$(rand_secret)"
ADMIN_HASH="$(generate_sha512_hash "$ADMIN_PASS")"
PG_ROOT_PASS="$(rand_secret)"
BFF_PASS="$(rand_secret)"
LISTMONK_PASS="$(rand_secret)"
STALWART_DB_PASS="$(rand_secret)"
DEMO_MBX_PASS="$(rand_secret)"
RESTIC_PASS="$(rand_secret)"

cat > "$SECRETS_FILE" <<EOF
# SpaceY-OS 自动生成的强随机凭据（$(date '+%Y-%m-%d %H:%M:%S')）
# 安全警告：本文件权限必须为 600，严禁提交至 Git 或在明文聊天中转发！

STALWART_ADMIN_PASSWORD=${ADMIN_PASS}
STALWART_ADMIN_SECRET_HASH='${ADMIN_HASH}'
POSTGRES_PASSWORD=${PG_ROOT_PASS}
BFF_DB_PASSWORD=${BFF_PASS}
LISTMONK_DB_PASSWORD=${LISTMONK_PASS}
STALWART_DB_PASSWORD=${STALWART_DB_PASS}
DEMO_MAILBOX_PASSWORD=${DEMO_MBX_PASS}
RESTIC_PASSWORD=${RESTIC_PASS}
EOF
chmod 600 "$SECRETS_FILE"

printf '%s\n' "$RESTIC_PASS" > "$RESTIC_PASS_FILE"
chmod 600 "$RESTIC_PASS_FILE"

log_info "已安全生成密钥文件（权限 600）："
log_info "  - ${SECRETS_FILE}"
log_info "  - ${RESTIC_PASS_FILE}（供 infra/backup 异地备份使用，请务必离线妥善备份！）"
log_info "下一步：将 ${SECRETS_FILE} 中的字段填入 infra/stalwart/.env 并执行 chmod 600 infra/stalwart/.env。"
