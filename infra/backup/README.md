# SpaceY-OS 异地加密备份、恢复演练与树莓派 SSD 断电保护手册（T2）

本目录提供树莓派 5 核心邮件数据（Stalwart RocksDB + 配置文件 + PostgreSQL 16 多业务库）面向 **Cloudflare R2** 的 `restic` **每日增量加密备份方案**、**季度无侵入恢复演练脚本**，以及面向家庭内网硬件的 **SSD 断电保护 / UPS 运维指南**。

---

## 一、方案设计原则

1. **客户端端到端强加密**：所有数据在离开树莓派前由 `restic`（AES-256-CTR + Poly1305）加密，Cloudflare R2 仅保存密文块；免费 10GB 存储且免出站恢复流量费。
2. **数据库与 RocksDB 一致性保障**：
   - **PostgreSQL 16**：执行 `pg_dumpall --globals-only` 与逐库 `pg_dump -Fc`（custom 压缩格式），确保事务一致性与单库精细恢复能力。
   - **Stalwart（RocksDB）**：默认采用 `quiesce` 两阶段同步策略——先在线热同步一次 `rsync` 将差异缩到最小，再短暂停机 Stalwart（通常仅 2–10 秒）完成最终一致性对齐并**立即拉起容器**（内置 `trap` 异常钩子确保任何错误都会恢复启动）。短暂停机期间的外部来信由 1C2G VPS 上的 Edge Spooler SQLite 队列安全缓冲，做到 **零丢信**。
3. **验证可恢复性（拒绝“薛定谔的备份”）**：每次备份写入 `backup-manifest.json` 与 `checksums.sha256` 并执行 `restic check --read-data-subset=5%`；每季度自动/手动运行 `drill-restore.sh` 恢复至独立隔离临时目录，逐项验证 SHA256、RocksDB `CURRENT` 与 `pg_restore --list`。

---

## 二、目录结构

```text
infra/backup/
├── README.md                                  # 本文档：R2 配置、定时备份、恢复演练与 UPS 指南
├── .gitignore                                 # 忽略本地密钥、日志与临时演练目录
├── .env.example                               # R2 与 restic 备份环境模板（不含真实密钥）
├── scripts/
│   ├── lib.sh                                 # 日志、安全配置加载、模板渲染与 Webhook 通知
│   ├── backup-to-r2.sh                        # 每日一致性导出 + restic 加密备份 + prune + check
│   ├── drill-restore.sh                       # 季度隔离目录恢复演练与完整性校验脚本
│   └── install-backup-schedule.sh             # 安装 restic 与 systemd timer（或 cron）
└── templates/
    ├── spacey-backup.service.tmpl             # systemd 每日备份服务单元
    ├── spacey-backup.timer.tmpl               # systemd 每日凌晨 03:30 定时器
    ├── spacey-restore-drill.service.tmpl      # systemd 季度恢复演练服务单元
    ├── spacey-restore-drill.timer.tmpl        # systemd 季度恢复演练定时器
    └── spacey-backup.cron.tmpl                # cron 备选调度模板（/etc/cron.d/spacey-backup）
```

---

## 三、部署步骤（Cloudflare R2 + restic）

### 步骤 1：在 Cloudflare 准备 R2 Bucket 与最小权限 Token

1. 登录 Cloudflare Dashboard → **R2 Object Storage** → 新建 Bucket（例如 `spacey-mail-backup`，位置可选 `APAC` 或 `Automatic`）。
2. 记录右侧栏的 **Account ID**（用于拼接 S3 Endpoint：`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`）。
3. 进入 **Manage R2 API Tokens** → **Create API Token**：
   - 权限：**Object Read & Write**
   - 作用域（Specify bucket）：**仅勾选 `spacey-mail-backup`**（遵循最小权限原则）
   - 保存生成的 `Access Key ID` 与 `Secret Access Key`。

### 步骤 2：在树莓派 5 写入受保护的备份凭据（`chmod 600`）

```bash
sudo mkdir -p /etc/spacey/backup
sudo chmod 700 /etc/spacey/backup

# 1. 复制环境配置模板并收紧权限
sudo cp infra/backup/.env.example /etc/spacey/backup/backup.env
sudo chmod 600 /etc/spacey/backup/backup.env

# 2. 写入 Restic 仓库加密口令（可复用 stalwart/scripts/gen-secrets.sh 生成的 secrets/restic-password）
sudo cp infra/stalwart/secrets/restic-password /etc/spacey/backup/restic-password
sudo chmod 600 /etc/spacey/backup/restic-password
```

> **极端重要提醒**：请立即将 `/etc/spacey/backup/restic-password` 的口令内容**离线备份到你的密码管理器（如 1Password / Bitwarden）或打印纸质存档**。如果树莓派 SSD 彻底损坏且丢失该口令，R2 上的加密备份将**永久无法解密**。

编辑 `/etc/spacey/backup/backup.env`，填入真实的 `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY` 与 `RESTIC_REPOSITORY`。

### 步骤 3：安装 `restic` 并启用每日定时备份（systemd timer 推荐）

```bash
# 推荐：安装 restic/rsync 并启用每日备份 + 季度自动演练 systemd timer
sudo bash infra/backup/scripts/install-backup-schedule.sh \
  --env-file /etc/spacey/backup/backup.env \
  --scheduler systemd

# 备选：如偏好传统 cron，改为：
# sudo bash infra/backup/scripts/install-backup-schedule.sh \
#   --env-file /etc/spacey/backup/backup.env \
#   --scheduler cron
```

### 步骤 4：首次初始化 R2 仓库并执行手工备份验证

```bash
# 先干跑检查参数（不修改任何线上状态）
sudo bash infra/backup/scripts/backup-to-r2.sh \
  --env-file /etc/spacey/backup/backup.env --dry-run

# 首次初始化仓库并完成第一份加密全量快照
sudo bash infra/backup/scripts/backup-to-r2.sh \
  --env-file /etc/spacey/backup/backup.env --init-repo
```

确认定时任务已激活并查看日志：

```bash
systemctl list-timers --no-pager 'spacey-*'
sudo journalctl -u spacey-backup.service -n 50 --no-pager
```

---

## 四、季度恢复演练与灾难恢复 SOP

### 1. 执行季度无侵入恢复演练

该脚本会将最新快照解密恢复到独立的 `/mnt/spacey-ssd/restore-drills/drill-*` 目录，**绝不覆盖线上生产数据**，自动验证 `restic check`、SHA256 清单、Stalwart `config.toml`、RocksDB `CURRENT` 与 PostgreSQL `pg_restore --list`，完成后自动清理临时目录：

```bash
sudo bash infra/backup/scripts/drill-restore.sh --env-file /etc/spacey/backup/backup.env

# 若希望演练后保留目录以便人工翻看文件，追加 --keep-temp（检查完毕请手动 rm -rf）
sudo bash infra/backup/scripts/drill-restore.sh --env-file /etc/spacey/backup/backup.env --keep-temp
```

### 2. 灾难恢复（RTO ≈ 15–30 分钟，RPO ≤ 24 小时）

当树莓派 5 SSD 故障更换新盘后，恢复步骤如下：

1. 按 `infra/stalwart/README.md` 格式化新 SSD 为 `ext4` 并挂载到 `/mnt/spacey-ssd`。
2. 恢复 `/etc/spacey/backup/backup.env` 与离线保管的 `/etc/spacey/backup/restic-password`（均设 `chmod 600`）。
3. 执行恢复到临时目录：
   ```bash
   sudo bash infra/backup/scripts/drill-restore.sh --env-file /etc/spacey/backup/backup.env --keep-temp
   ```
4. 停止目标容器（若已运行），将恢复出的 `stalwart/` 同步回 `/mnt/spacey-ssd/stalwart/` 并确保 `etc/config.toml` 权限为 `600`。
5. 启动 `spacey-stalwart` 与干净的 `spacey-postgres`，依次恢复 PostgreSQL 全局角色与业务库：
   ```bash
   RESTORED="<演练脚本输出的 RESTORED_ROOT 路径>"
   docker exec -i spacey-postgres psql -U spacey_root -d postgres < "${RESTORED}/postgres/globals.sql"
   for f in "${RESTORED}"/postgres/*.dump; do
     db="$(basename "$f" .dump)"
     [ "$db" = "postgres" ] && continue
     docker exec -i spacey-postgres pg_restore -U spacey_root -d "$db" --clean --if-exists < "$f"
   done
   ```
6. 运行 `sudo bash infra/stalwart/scripts/verify-stalwart.sh` 全面验收，最后删除临时恢复目录。

---

## 五、树莓派 5 SSD 断电保护与 UPS 运维提示

树莓派 5 部署在家庭环境中，**意外断电是导致本地 NVMe SSD 文件系统或 RocksDB/PostgreSQL 损坏的首要风险**。建议按以下四层防护落实：

### 1. 硬件电源与迷你 UPS（强烈建议）
- **供电规格**：树莓派 5 满载外挂 NVMe SSD 时对电源纹波敏感，务必使用官方 **5V / 5A（27W）USB-C PD** 电源，避免欠压（`vcgencmd get_throttled` 应始终返回 `0x0`）。
- **推荐 UPS 方案（二选一）**：
  - **方案 A（最省心，适合整机+路由器一起保护）**：百元级家用后备式 AC UPS（如山特/APC 600VA 带 USB 通讯口），同时给光猫/路由器 + 树莓派 5 供电，市电中断时不仅避免断电，还可维持家庭宽带短时在线。
  - **方案 B（紧凑型直流 UPS）**：专为树莓派 5 设计的 5V/5A USB-C PD 直流 UPS 扩展板（如 Geekworm X1200/X1202 系列，带电量检测与 GPIO 断电触发关机）。

### 2. 自动安全关机联动（NUT / GPIO）
- 若使用带 USB 接口的 AC UPS，建议在树莓派安装 **NUT（Network UPS Tools）**：
  ```bash
  sudo apt-get install -y nut
  # 当电池电量低于 25% 或停电持续超过 5 分钟时触发：
  #   1. 先优雅停止 Docker 容器（docker compose stop，确保 RocksDB 与 PostgreSQL 落盘刷盘）
  #   2. 再执行 systemctl poweroff
  ```
- 若使用树莓派 UPS HAT，请配置官方守护脚本在低电量时先执行 `docker stop -t 20 spacey-stalwart spacey-postgres`，再触发 `shutdown -h now`。

### 3. 文件系统与内核刷盘加固
- `prepare-ssd.sh` 已为 `/mnt/spacey-ssd` 启用 `ext4` + `defaults,noatime,commit=5,barrier=1,data=ordered,nofail`：
  - `barrier=1,data=ordered`：保证日志提交顺序，大幅降低断电元数据损坏概率；
  - `commit=5`：每 5 秒将脏数据刷入磁盘，缩小掉电数据窗口；
  - `noatime` + `fstrim.timer`：减少无意义的读取写放大，延长 NVMe SSD 寿命。
- PostgreSQL 容器已强制开启 `synchronous_commit=on` 与 `full_page_writes=on`（防止断电页撕裂）。

### 4. 日常健康巡检命令
```bash
# 检查树莓派是否发生过欠压/过热降频（0x0 表示完全正常）
vcgencmd get_throttled
vcgencmd measure_temp

# 检查 NVMe SSD SMART 健康度与磨损百分比（需安装 nvme-cli / smartmontools）
sudo smartctl -a /dev/nvme0n1 | grep -E 'Critical Warning|Temperature|Percentage Used|Media and Data Integrity Errors'
```
