#!/usr/bin/env bash
# SpaceY-OS 密钥对生成辅助脚本（本地/安全环境运行）
# 生成 WireGuard Hub & Client 密钥对、PresharedKey 及 T3 预留 HMAC 密钥
# 安全保障：全程 umask 077、目录 700、文件 600、自动校验 .gitignore 防止意外提交

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=./common.sh
source "${SCRIPT_DIR}/common.sh"

OUT_DIR="${INFRA_DIR}/secrets"
FORCE="false"
PRINT_PUBLIC_ONLY="false"

usage() {
  cat <<'EOF'
用法：bash infra/scripts/gen-keys.sh [选项]

说明：
  在本地安全目录生成 WireGuard（VPS Hub + 树莓派 5 Client）密钥对、
  PresharedKey 及 Edge Spooler HMAC 共享密钥，自动设置 chmod 600。

选项：
  --out-dir <目录>   指定密钥输出目录（默认：infra/secrets）
  --force            覆盖已存在的密钥文件（默认拒绝覆盖，保证幂等安全）
  --print-public     生成后在终端仅打印公钥（不打印私钥）
  -h, --help         显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out-dir)
      [[ $# -ge 2 ]] || die "--out-dir 需要指定目录路径"
      OUT_DIR="$2"
      shift 2
      ;;
    --force)
      FORCE="true"
      shift
      ;;
    --print-public)
      PRINT_PUBLIC_ONLY="true"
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

# 强制权限掩码，确保所有中间文件和目标文件自创建起即不可被同组/其他用户读取
umask 077

if ! command -v wg >/dev/null 2>&1; then
  die "未找到 wg 命令。请先安装 wireguard-tools（Debian/Ubuntu/树莓派：sudo apt install -y wireguard-tools；macOS：brew install wireguard-tools）。"
fi

# 若输出目录位于 Git 仓库内，强制校验已被 .gitignore 忽略，防止误提交真实私钥
if command -v git >/dev/null 2>&1 && git -C "$INFRA_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  REPO_ROOT="$(git -C "$INFRA_DIR" rev-parse --show-toplevel)"
  ABS_OUT_PARENT="$(cd "$(dirname "$OUT_DIR")" 2>/dev/null && pwd || true)"
  if [[ -n "$ABS_OUT_PARENT" && "${ABS_OUT_PARENT}/$(basename "$OUT_DIR")" == "${REPO_ROOT}"* ]]; then
    if ! git -C "$REPO_ROOT" check-ignore -q "${OUT_DIR}/keys.env"; then
      die "安全拦截：目标路径 ${OUT_DIR}/keys.env 未被 .gitignore 忽略！请将其移出 Git 仓库或先更新 .gitignore。"
    fi
  fi
fi

mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"

KEYS_FILE="${OUT_DIR}/keys.env"
VPS_ENV_SNIPPET="${OUT_DIR}/vps.secrets.env"
PI5_ENV_SNIPPET="${OUT_DIR}/pi5.secrets.env"

if [[ -f "$KEYS_FILE" && "$FORCE" != "true" ]]; then
  die "检测到已有密钥文件：${KEYS_FILE}。为避免意外覆盖线上密钥，已停止生成；如需重新生成请显式传入 --force。"
fi

log_info "正在生成 WireGuard Curve25519 密钥对与 PresharedKey..."
VPS_PRIV="$(wg genkey)"
VPS_PUB="$(printf '%s' "$VPS_PRIV" | wg pubkey)"
PI5_PRIV="$(wg genkey)"
PI5_PUB="$(printf '%s' "$PI5_PRIV" | wg pubkey)"
WG_PSK="$(wg genpsk)"

if command -v openssl >/dev/null 2>&1; then
  EDGE_HMAC="$(openssl rand -hex 32)"
elif [[ -r /dev/urandom ]]; then
  EDGE_HMAC="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
else
  die "无法生成随机 HMAC 密钥（缺少 openssl 且 /dev/urandom 不可读）。"
fi

# 汇总文件（仅保留在本地加密备份，勿上传至公网或 Git）
cat > "$KEYS_FILE" <<EOF
# SpaceY-OS 自动生成密钥汇总（严禁提交至 Git！权限必须为 600）
# 生成时间：$(date -u '+%Y-%m-%dT%H:%M:%SZ')
WG_VPS_PRIVATE_KEY=${VPS_PRIV}
WG_VPS_PUBLIC_KEY=${VPS_PUB}
WG_PI5_PRIVATE_KEY=${PI5_PRIV}
WG_PI5_PUBLIC_KEY=${PI5_PUB}
WG_PRESHARED_KEY=${WG_PSK}
EDGE_HMAC_SECRET=${EDGE_HMAC}
EOF
chmod 600 "$KEYS_FILE"

# 最小权限拆分文件：VPS 仅需自身私钥 + Pi5 公钥 + PSK + HMAC
cat > "$VPS_ENV_SNIPPET" <<EOF
# 仅下发至 1C2G 公网 VPS（chmod 600）
WG_VPS_PRIVATE_KEY=${VPS_PRIV}
WG_PI5_PUBLIC_KEY=${PI5_PUB}
WG_PRESHARED_KEY=${WG_PSK}
EDGE_HMAC_SECRET=${EDGE_HMAC}
EOF
chmod 600 "$VPS_ENV_SNIPPET"

# 最小权限拆分文件：树莓派 5 仅需自身私钥 + VPS 公钥 + PSK
cat > "$PI5_ENV_SNIPPET" <<EOF
# 仅下发至树莓派 5（chmod 600）
WG_PI5_PRIVATE_KEY=${PI5_PRIV}
WG_VPS_PUBLIC_KEY=${VPS_PUB}
WG_PRESHARED_KEY=${WG_PSK}
EOF
chmod 600 "$PI5_ENV_SNIPPET"

log_info "密钥生成完成（全部已设置 chmod 600）："
log_info "  - 完整汇总：${KEYS_FILE}"
log_info "  - VPS 专用：${VPS_ENV_SNIPPET}"
log_info "  - 树莓派专用：${PI5_ENV_SNIPPET}"

if [[ "$PRINT_PUBLIC_ONLY" == "true" ]]; then
  printf '\n--- 公钥摘要（私钥未在终端输出） ---\n'
  printf 'WG_VPS_PUBLIC_KEY=%s\n' "$VPS_PUB"
  printf 'WG_PI5_PUBLIC_KEY=%s\n' "$PI5_PUB"
fi

log_info "分发提示：请通过 scp 加密通道分别将对应密钥填入 VPS 与树莓派的 infra/.env，并在两端执行 chmod 600 infra/.env。"
