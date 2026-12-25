#!/bin/sh
# SpaceY-OS PostgreSQL 16 首次初始化脚本
# 作用：为阶段二 Next.js BFF（spacey_bff）、阶段三 Listmonk（listmonk）及可选 Stalwart（stalwart）
#       分别创建独立数据库与最小权限角色。
# 说明：该脚本仅在 PostgreSQL 数据目录为空时由官方 postgres:16-alpine 镜像自动执行一次。
set -eu

create_role_and_db() {
  role_name="$1"
  role_pass="$2"
  db_name="$3"

  if [ -z "$role_name" ] || [ -z "$role_pass" ] || [ -z "$db_name" ]; then
    echo "[WARN] 跳过空参数数据库初始化：role=${role_name:-<empty>} db=${db_name:-<empty>}"
    return 0
  fi

  case "$role_pass" in
    REPLACE_WITH_*)
      echo "[ERROR] 检测到未替换的占位密码（role=${role_name}），中止初始化。" >&2
      exit 1
      ;;
  esac

  echo "[INFO] 初始化 PostgreSQL 角色 '${role_name}' 与数据库 '${db_name}'..."
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -v role_name="$role_name" \
    -v role_pass="$role_pass" \
    -v db_name="$db_name" <<'EOSQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'role_name', :'role_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'role_name')
\gexec

SELECT format('CREATE DATABASE %I OWNER %I ENCODING ''UTF8''', :'db_name', :'role_name')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db_name')
\gexec

SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db_name')
\gexec

SELECT format('GRANT ALL PRIVILEGES ON DATABASE %I TO %I', :'db_name', :'role_name')
\gexec
EOSQL
}

create_role_and_db "${BFF_DB_USER:-spacey_bff}" "${BFF_DB_PASSWORD:-}" "${BFF_DB_NAME:-spacey_bff}"
create_role_and_db "${LISTMONK_DB_USER:-listmonk}" "${LISTMONK_DB_PASSWORD:-}" "${LISTMONK_DB_NAME:-listmonk}"
create_role_and_db "${STALWART_DB_USER:-stalwart}" "${STALWART_DB_PASSWORD:-}" "${STALWART_DB_NAME:-stalwart}"

echo "[INFO] SpaceY-OS PostgreSQL 16 多业务库初始化完成。"
