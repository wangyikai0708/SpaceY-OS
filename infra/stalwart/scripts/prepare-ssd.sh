#!/usr/bin/env bash
# SpaceY-OS 树莓派 5 NVMe SSD 检查与 ext4 格式化挂载辅助脚本
# 默认模式（--inspect）仅执行只读检查，绝不修改任何分区或数据！
# 说明：
#   T1 实机巡检发现部分树莓派 NVMe SSD 默认使用 exfat 分区，而 exfat 不支持 Linux 权限与
#   POSIX 文件锁，会导致 Stalwart RocksDB 与 PostgreSQL 启动失败或数据损坏。
#   本脚本用于在部署前安全核查，并在用户显式二次确认后格式化为 ext4 + noatime 挂载。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"

MODE="inspect"
TARGET_DEV=""
MOUNT_POINT="/mnt/spacey-ssd"
LABEL="spacey-ssd"
CONFIRM_ERASE="false"

usage() {
  cat <<'EOF'
用法：sudo bash infra/stalwart/scripts/prepare-ssd.sh [选项]

选项：
  --inspect                        只读检查当前块设备、挂载点与文件系统（默认行为）
  --format-device <DEV>            将指定空分区格式化为 ext4 并挂载（例如 /dev/nvme0n1p1）
  --mount-point <DIR>              目标挂载目录（默认：/mnt/spacey-ssd）
  --label <LABEL>                  ext4 分区卷标（默认：spacey-ssd）
  --yes-i-know-this-erases-data    显式确认擦除目标分区（与 --format-device 配合使用）
  -h, --help                       显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --inspect)
      MODE="inspect"
      shift
      ;;
    --format-device)
      MODE="format"
      TARGET_DEV="$2"
      shift 2
      ;;
    --mount-point)
      MOUNT_POINT="$2"
      shift 2
      ;;
    --label)
      LABEL="$2"
      shift 2
      ;;
    --yes-i-know-this-erases-data)
      CONFIRM_ERASE="true"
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

inspect_disks() {
  log_info "=== 当前块设备与文件系统只读巡检 ==="
  if command -v lsblk >/dev/null 2>&1; then
    lsblk -o NAME,SIZE,FSTYPE,LABEL,UUID,MOUNTPOINTS
  else
    df -Th
  fi
  echo
  if [[ -d "$MOUNT_POINT" ]]; then
    local fstype
    fstype="$(df -T "$MOUNT_POINT" 2>/dev/null | awk 'NR==2 {print $2}' || true)"
    log_info "目标路径 ${MOUNT_POINT} 当前所在文件系统：${fstype:-unknown}"
    if [[ "$fstype" =~ ^(exfat|vfat|ntfs|fuseblk)$ ]]; then
      log_warn "${MOUNT_POINT} 处于 ${fstype} 分区，不能直接运行 Stalwart/PostgreSQL！"
    fi
  else
    log_info "目标路径 ${MOUNT_POINT} 尚未创建。"
  fi
}

if [[ "$MODE" == "inspect" ]]; then
  inspect_disks
  exit 0
fi

require_root
require_command lsblk
require_command blkid
require_command mkfs.ext4
require_command mount
require_command umount

[[ -n "$TARGET_DEV" ]] || die "请通过 --format-device 指定目标分区（例如 /dev/nvme0n1p1）。"
[[ -b "$TARGET_DEV" ]] || die "目标设备不存在或不是块设备：${TARGET_DEV}"
[[ "$CONFIRM_ERASE" == "true" ]] || die "安全保护：格式化操作会清空 ${TARGET_DEV} 全部数据！如已确认该分区为空盘，请追加 --yes-i-know-this-erases-data 重试。"

# 防误格式化根分区或引导分区
ROOT_SRC="$(findmnt -n -o SOURCE / 2>/dev/null || true)"
BOOT_SRC="$(findmnt -n -o SOURCE /boot/firmware 2>/dev/null || findmnt -n -o SOURCE /boot 2>/dev/null || true)"
if [[ "$TARGET_DEV" == "$ROOT_SRC" || "$TARGET_DEV" == "$BOOT_SRC" ]]; then
  die "安全保护触发：${TARGET_DEV} 是系统根分区或引导分区，严禁格式化！"
fi

# 检查目标设备当前是否被挂载
CURRENT_MNT="$(findmnt -n -o TARGET --source "$TARGET_DEV" 2>/dev/null || true)"
if [[ -n "$CURRENT_MNT" ]]; then
  log_info "正在卸载当前挂载点：${TARGET_DEV} -> ${CURRENT_MNT}..."
  umount "$TARGET_DEV"
fi

log_info "正在将 ${TARGET_DEV} 格式化为 ext4（卷标：${LABEL}）..."
mkfs.ext4 -F -L "$LABEL" -m 1 "$TARGET_DEV"

UUID="$(blkid -s UUID -o value "$TARGET_DEV")"
[[ -n "$UUID" ]] || die "无法读取 ${TARGET_DEV} 的 UUID，请手动检查。"

mkdir -p "$MOUNT_POINT"

# 备份 /etc/fstab 并清理旧条目（按设备路径或旧挂载点）后幂等写入
cp -a /etc/fstab "/etc/fstab.bak.$(date +%Y%m%d%H%M%S)"
if [[ -n "$CURRENT_MNT" ]]; then
  sed -i "\|[[:space:]]${CURRENT_MNT}[[:space:]]|d" /etc/fstab
fi
sed -i "\|${MOUNT_POINT}|d" /etc/fstab
sed -i "\|UUID=${UUID}|d" /etc/fstab

# 使用 noatime,commit=5,barrier=1,data=ordered,nofail 兼顾 NVMe 寿命、断电元数据一致性与防开机卡死
printf 'UUID=%s %s ext4 defaults,noatime,commit=5,barrier=1,data=ordered,nofail 0 2\n' \
  "$UUID" "$MOUNT_POINT" >> /etc/fstab

mount -a
findmnt "$MOUNT_POINT" >/dev/null 2>&1 || mount "$MOUNT_POINT"

# 初始化 SpaceY-OS 标准目录结构
mkdir -p "${MOUNT_POINT}/stalwart/etc" "${MOUNT_POINT}/stalwart/data" \
         "${MOUNT_POINT}/postgres" "${MOUNT_POINT}/backup-staging"
chmod 750 "${MOUNT_POINT}/stalwart" "${MOUNT_POINT}/backup-staging"

# 开启 SSD 定期 TRIM，维持长期写入性能
if systemctl list-unit-files fstrim.timer >/dev/null 2>&1; then
  systemctl enable --now fstrim.timer || true
fi

log_info "NVMe SSD 准备完成："
df -Th "$MOUNT_POINT"
log_info "已创建目录：${MOUNT_POINT}/{stalwart,postgres,backup-staging}"
