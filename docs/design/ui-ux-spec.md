# SpaceY-OS UI/UX 信息架构与多域名产品交互规范

本文档定义「多域名自建邮箱管理系统（SpaceY-OS）」Web 端的信息架构（IA）、路由规范、关键页面线框结构、核心交互状态机、快捷键体系及移动端响应式方案，作为阶段二 **T6（管理后台 + BFF）** 与 **T7（统一收件箱与收发客户端）** 的唯一交互基准。

---

## 1. 角色模型与信息架构（IA）

### 1.1 角色与权限边界

| 角色 | 典型用户 | 可访问范围 | 核心高频操作 |
| :--- | :--- | :--- | :--- |
| **超级管理员（Owner / Admin）** | 域名与系统拥有者（需开启 TOTP MFA） | `/mail/*`、`/admin/*`、`/settings/*` | 添加域名与 DNS 巡检、创建/编辑/停用多域名邮箱账号、配置品牌主题与发信通道、日常收发全部授权邮箱 |
| **普通邮箱成员（Member）** | 团队成员或仅授权使用指定邮箱的用户 | `/mail/*`（仅限授权绑定的邮箱账号）、`/settings/profile`、`/settings/appearance`（个人覆盖偏好） | 统一收件箱/单账号收发信、搜索、标签管理、签名编辑、个人外观偏好 |

### 1.2 全局信息架构树

```mermaid
flowchart TD
    Root["SpaceY-OS Web App"] --> Auth["鉴权入口 /login"]
    Auth --> MFA["TOTP 双因素校验 /login/mfa"]

    Root --> Mail["邮件客户端 /mail"]
    Mail --> Unified["全部收件箱 Unified Inbox<br/>/mail?scope=unified"]
    Mail --> DomainView["按域名视图<br/>/mail?scope=domain:{domainId}"]
    Mail --> MailboxView["单账号完整文件夹视图<br/>/mail?scope=mailbox:{mailboxId}&folder={folder}"]
    Mail --> ThreadDetail["邮件阅读与安全渲染<br/>/mail/thread/{threadId}"]
    Mail --> Compose["富文本写信 / 回复抽屉或弹窗<br/>(Tiptap + 身份/签名联动)"]

    Root --> Admin["多域名管理后台 /admin (仅管理员)"]
    Admin --> AdminOverview["系统概览与队列健康 /admin/overview"]
    Admin --> Domains["域名与 DNS 绿灯巡检 /admin/domains"]
    Domains --> DomainWizard["新增域名向导 /admin/domains/new"]
    Domains --> DomainDetail["域名详情 / DNS 检测 / 品牌色与签名 /admin/domains/{id}"]
    Admin --> Mailboxes["邮箱账号与别名管理 /admin/mailboxes"]
    Admin --> Audit["安全审计日志 /admin/audit"]
    Admin --> Marketing["邮件营销看板 (阶段三 Listmonk 预留) /admin/marketing"]

    Root --> Settings["个性化与安全设置 /settings"]
    Settings --> Appearance["主题 Token 与品牌自定义 /settings/appearance"]
    Settings --> Signatures["多身份发件签名管理 /settings/signatures"]
    Settings --> Security["密码 / TOTP MFA / 活跃会话 /settings/security"]
```

---

## 2. 路由地图与 URL 状态设计

为保证「可收藏、可分享、刷新不丢状态、浏览器前进后退自然」，所有核心筛选条件与工作态均通过 URL 显式表达：

| 路由路径 | 页面名称 | 权限要求 | URL Query / 动态参数说明 |
| :--- | :--- | :--- | :--- |
| `/login` | 登录页（支持自定义品牌 Logo 与欢迎语） | 公开 | `?redirect=/mail` |
| `/login/mfa` | 管理员 TOTP MFA 验证码 / 恢复码校验 | 预登录态 | 自动继承 `redirect` |
| `/mail` | 邮件工作台（默认进入「全部收件箱」） | 登录用户 | `scope=unified \| domain:<id> \| mailbox:<id>`<br/>`folder=inbox \| sent \| drafts \| archive \| spam \| trash \| label:<slug>`<br/>`q=<关键词>&unread=1&hasAttachment=1`<br/>`msg=<emailId>`（三栏模式选中邮件） |
| `/mail/thread/[threadId]` | 独立邮件会话详情页（极简列表模式 & 移动端主详情路由） | 登录用户 | 保留来源列表上下文用于快速返回 |
| `/admin/overview` | 系统总览（域名健康、VPS Spooler 队列状态、今日发信配额） | Admin | — |
| `/admin/domains` | 多域名列表与 DNS 状态看板 | Admin | `status=all \| ready \| pending \| error` |
| `/admin/domains/new` | 新增域名与 DNS 绿灯配置向导（3 步向导） | Admin | `step=1 \| 2 \| 3` |
| `/admin/domains/[domainId]` | 单域名详情（DNS 逐项检测、默认发信通道、品牌色/Logo、默认签名） | Admin | `tab=dns \| branding \| channel \| mailboxes` |
| `/admin/mailboxes` | 全站多域名邮箱账号与别名集中管理 | Admin | `domainId=<id>&status=active \| archived \| rejected&q=<关键词>` |
| `/admin/audit` | 关键管理与安全审计日志（建号、停用、改密、白名单同步结果） | Admin | `action=<type>&page=1` |
| `/admin/marketing` | 阶段三营销模块占位页（展示 Listmonk 接入规划与隔离域名指引） | Admin | Phase 3 启用 |
| `/settings/appearance` | 品牌与页面自定义中心（色板、深浅模式、布局、密度、域名配色预览） | 登录用户 | 管理员可切换「个人偏好 / 全站默认」 |
| `/settings/signatures` | 按域名/邮箱维度的发件签名模板管理 | 登录用户 | — |
| `/settings/security` | 账号安全（修改密码、绑定/重置 TOTP MFA、查看活跃设备） | 登录用户 | — |

---

## 3. 关键页面线框结构与交互细则

### 3.1 登录与管理员 MFA（`/login` & `/login/mfa`）

```text
+-----------------------------------------------------------------------+
|  [SpaceY-OS Logo]                                      [浅色/深色切换] |
|                                                                       |
|                     +-------------------------------+                 |
|                     |  (自定义品牌徽标)              |                 |
|                     |  登录 SpaceY Mail              |                 |
|                     |  统一管理您的全部自有域名邮箱    |                 |
|                     |                               |                 |
|                     |  邮箱账号 / 管理员账号          |                 |
|                     |  [ hi@branda.com            ] |                 |
|                     |  密码                          |                 |
|                     |  [ ••••••••••••      (👁) ]   |                 |
|                     |                               |                 |
|                     |  [      登录并进入工作台     ] |                 |
|                     +-------------------------------+                 |
|                                                                       |
|  * 管理员首次登录若未开启 MFA，将在登录后强制进入 2 步 TOTP 绑定引导      |
+-----------------------------------------------------------------------+
```

- **安全与体验要点**：
  - 密码错误与账号停用返回统一脱敏提示，防止账号枚举；连续失败 5 次触发递增冷却倒计时。
  - 管理员进入 `/login/mfa` 后自动聚焦 6 位数字 OTP 输入框，支持整段粘贴自动填满并提交；底部提供「使用 8 位一次性恢复码」兜底入口。

---

### 3.2 现代 Web 收发客户端（`/mail`）

已确认桌面端默认采用 **标准三栏布局（Three-Pane）**，并采用 **黑白灰微透雾感浮层 + 左侧极简图标轨 + 圆润大圆角组件框** 的视觉骨架（同时在 `/settings/appearance` 与顶部保留切换为极简两栏列表的扩展能力）：
1. **标准三栏布局（已确认默认）**：`极简图标轨 (56px)` + `左导航树面板 (220px，纯黑主激活胶囊 + 细竖线域名/账号树 + 纯白子项胶囊)` + `中间邮件列表 (340–400px)` + `右侧安全读信区 (Flex 1)`。
2. **极简两栏列表布局（可选自定义）**：`左导航面板` + `宽幅邮件列表`，点击行进入 `/mail/thread/[threadId]` 全幅阅读。

```text
+--------------------+-------------------------------+-------------------------------------------+
| [Logo] SpaceY Mail | 🔍 搜索全部域名邮件 (/) [筛选]  | [←] [归档 e] [垃圾 !] [删除 #] [标未读] [⋯] |
| [+ 写新邮件 (c)]   +-------------------------------+-------------------------------------------+
|                    | 🔔 2 封新邮件到达 [点击查看]    | 主题：Q4 品牌官网改版视觉稿确认               |
| 视图范围            +-------------------------------+ 发件人：Alice <alice@client.io>            |
| ● 全部收件箱   (12) | ● [brandA.com] Alice    10:42 | 收件人：hi@brandA.com  [brandA.com]        |
|   未读          (4) |   Q4 品牌官网改版视觉稿确认     | 安全验签：✔ SPF  ✔ DKIM  ✔ DMARC          |
|   星标          (2) |   附件：ui-v2.fig (4.2MB)     +-------------------------------------------+
|   已发送            +-------------------------------+ 🛡 已拦截 3 张外链图片以防追踪               |
|   草稿          (1) | ○ [brandB.com] Stripe   09:15 |    [仅本次显示图片]  [始终信任该发件人]      |
|   归档 / 垃圾 / 回收 |   Invoice #2026-12 账单通知    +-------------------------------------------+
|                    |   support@brandB.com          |                                           |
| 按域名 / 账号切换   +-------------------------------+   +-----------------------------------+   |
| ▾ 🟣 brandA.com (7) | ● [spacey.io] GitHub    昨天   |   |  <iframe sandbox="allow-popups    |   |
|     hi@         (5) |   [SpaceY-OS] PR #12 合并提醒  |   |   allow-popups-to-escape-sandbox" |   |
|     billing@    (2) |   ops@spacey.io               |   |   srcdoc="DOMPurify(html)">       |   |
| ▾ 🔵 brandB.com (4) +-------------------------------+   |  邮件正文完全隔离渲染，不污染外层   |   |
|     support@    (4) |                               |   |  样式、不执行脚本、不泄露 Cookie    |   |
| ▸ 🟢 spacey.io  (1) |                               |   +-----------------------------------+   |
|                    |                               |                                           |
| ─────────────────  |                               | 📎 附件 (1)：ui-v2.fig (4.2 MB) [安全下载]  |
| ⚙ 域名与账号管理台   |                               +-------------------------------------------+
| 🎨 主题与布局自定义  |                               | [↩ 回复 (r)] [↩↩ 回复全部 (a)] [↪ 转发 (f)] |
+--------------------+-------------------------------+-------------------------------------------+
```

#### 核心交互细则
1. **统一收件箱（Unified Inbox）与域名徽章**：
   - 在 `scope=unified` 下，所有授权邮箱按 `receivedAt` 倒序聚合展示；每条邮件行清晰展示 **彩色域名徽章**（如 `[brandA.com]`），悬停或详情区显示完整收件邮箱（如 `hi@brandA.com`）。
   - 点击左侧任一域名（如 `brandA.com`）切换至「按域名聚合视图」，点击域名下具体邮箱（如 `hi@`）进入「单账号完整文件夹视图」，顶部面包屑支持一键返回「全部收件箱」。
2. **安全读信（DOMPurify + 沙箱 `iframe`）**：
   - 正文由 BFF 或前端经 DOMPurify 严格白名单过滤（剔除 `<script>`、`<iframe>`、内联事件、危险协议）。
   - 默认改写所有外链 `<img src="http(s)://...">` 与 CSS `url(...)` 为占位符并展示顶部安全横幅：「已拦截 N 张外链图片以防追踪（隐藏真实 IP 与打开回执）」。
   - 用户点击「仅本次显示图片」仅重渲染当前邮件；点击「始终信任该发件人」写入 BFF 信任发件人表。
   - 邮件头默认折叠展示紧凑安全芯片（`SPF / DKIM / DMARC` 通过绿标、异常黄/红标），点击可展开完整原始路由与验签详情。
   - 附件下载统一走 `/api/mail/attachments/[blobId]`（BFF 校验当前用户是否有该邮箱访问权限 + `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff`）；对 `.exe/.js/.bat/.scr/.html` 等高风险扩展名弹出二次确认提示。
3. **写信 / 回复体验（Tiptap + 身份联动）**：
   - 桌面端默认以 **右下角可最小化/全屏展开的浮动写信窗口** 打开（支持边看原邮件边写信，最多同时保留 2 个折叠草稿条）；移动端全屏抽屉打开。
   - **回复身份自动匹配**：点击「回复 / 回复全部」时，自动读取原邮件的 `deliveredTo` / 匹配的己方 `to` 地址作为 `From`，禁止误用其他域名回复导致身份暴露；若用户手动切换 `From` 为其他域名，显示轻量提示并自动替换对应域名签名。
   - **Tiptap 富文本能力**：支持常见 Markdown 快捷输入（`#` 标题、`**` 加粗、`- ` 列表、`> ` 引用、```` ``` ```` 代码块）、粘贴图片自动转为内联附件、草稿 3 秒防抖自动保存到 JMAP Drafts、附件拖拽上传与 25 MiB 上限前端前置校验（对齐 Cloudflare/中继单封上限）。
4. **全文检索与筛选**：
   - 顶部搜索框支持组合语法与可视化筛选胶囊：`domain:brandA.com`、`from:alice`、`has:attachment`、`is:unread`、`after:2026-12-01`。
   - 检索默认遵循当前 `scope`，并一键提供「在全部域名中搜索」切换按钮。

---

### 3.3 多域名与 DNS 绿灯巡检管理台（`/admin/domains` & `/admin/domains/new`）

```text
+---------------------------------------------------------------------------------+
| 多域名管理台                              [🔍 搜索域名]   [🔄 全部复检] [+ 添加域名] |
+---------------------------------------------------------------------------------+
| 域名 / 品牌标识         | DNS 健康度         | 邮箱数 | 发信通道       | 状态    |
| -----------------------+--------------------+--------+---------------+-------- |
| 🟣 brandA.com          | 🟢 5/5 全部通过     |  4 个  | AWS SES 日常  | ● 已启用 |
| 🔵 brandB.com          | 🟡 4/5 DMARC 建议升级|  2 个  | AWS SES 日常  | ● 已启用 |
| 🟢 spacey.io           | 🔴 2/5 缺 DKIM/SPF  |  0 个  | 未就绪(禁用发信)| ◌ 待配置 |
+---------------------------------------------------------------------------------+

点击「+ 添加域名」进入 3 步防呆向导：
Step 1: 输入域名 & 品牌设定（域名、品牌显示名、徽章主色、Logo、默认发信通道 SES/Resend）
Step 2: DNS 记录清单与一键巡检（展示 MX / SPF / DKIM / DMARC / Custom MAIL FROM 记录值、
        一键复制按钮、每条记录独立红/黄/绿灯状态与失败诊断建议；预留 Cloudflare API 自动下发开关）
Step 3: 绿灯确认与创建首个邮箱（全部必需项绿灯后解锁「启用该域名发信」，可直接顺手创建首个邮箱如 hi@domain）
```

---

### 3.4 邮箱账号集中管理与停用策略（`/admin/mailboxes`）

- **快速建号抽屉**：输入前缀（如 `hi`）+ 下拉选择已启用域名（实时校验重名）+ 设置存储配额（默认 2GB，可滑块/预设 `1G / 5G / 10G / 不限`）+ 初始密码（支持一键生成强密码并单次复制）+ 可选别名（如 `hello@brandA.com`）+ 授权给哪个平台登录用户（支持多账号归属同一人以汇总进统一收件箱）。
- **停用账号策略弹窗（核心业务防呆）**：点击「停用账号」时，强制管理员二选一，清晰告知链路影响：

| 停用策略 | 行为定义 | Stalwart 侧变更 | VPS Edge Spooler 白名单 | 历史邮件与恢复 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **策略 A：直接拒收（Reject）** | 立即停止接收任何新邮件，外部发信者在 Cloudflare/VPS 边缘收到 `550 5.1.1 User disabled` 退信 | 禁用登录、禁用发信与入站投递 | **立即移除**该地址及其专属别名 | 历史邮件保留在磁盘（管理员可只读查阅），不可登录；可一键恢复启用 | 账号泄露、离职员工永久回收、遭垃圾邮件轰炸的临时别名 |
| **策略 B：只读归档（Read-Only Archive）** *(推荐用于常规归档)* | 禁止登录发信与接收新外部来信（或可选开启「自动转发至指定归档邮箱」），并在 Web 端保留历史邮件只读检索入口 | 撤销 SMTP/发信权限，会话降级为只读归档态 | 移除常规投递（若勾选转发则改写映射目标） | 授权用户在统一收件箱/归档区仍可**只读查阅历史邮件与下载附件**，保留完整业务上下文 | 项目结束、临时活动邮箱归档、需留存审计/商务往来记录 |

---

### 3.5 品牌与页面自定义中心（`/settings/appearance`）

提供「左侧配置控件 + 右侧实时微缩预览」的所见即所得体验：
- **外观模式**：浅色雾感黑白灰（默认）/ 深色曜石黑白灰 / 跟随系统
- **主题主色调**：**黑白灰单色系（Monochrome Noir，已确认默认）** / 可选扩展色（Indigo / Emerald / Amber / 自定义 HEX）
- **域名徽章风格**：单色胶囊 + 6px 彩色圆点（默认，最契合黑白灰主调）/ 柔彩填充胶囊
- **工作台布局**：**标准三栏视图（已确认默认）** / 极简两栏列表
- **信息密度**：紧凑（Compact）/ 舒适（Comfortable，默认）/ 宽松（Spacious）
- **圆角风格**：**圆润大圆角（`soft_pill`，面板 `24px` + 卡片 `18px` + 胶囊按钮，已确认默认）** / 适中（`balanced`）/ 锐利（`sharp`）
- **品牌白标配置（仅管理员）**：工作区名称、左上角 Logo 上传（SVG/PNG）、登录页欢迎语、各域名专属徽章色点管理。

---

## 4. 核心交互状态机

### 4.1 邮件列表与内容区状态机（空态 / 加载态 / 乐观更新）

```mermaid
stateDiagram-v2
    [*] --> InitialLoading: 进入 /mail 或切换 scope
    InitialLoading --> SkeletonView: 渲染骨架屏 (>150ms 触发防闪烁)
    SkeletonView --> EmptyNoDomain: 管理员尚无任何绑定域名
    SkeletonView --> EmptyInboxZero: 当前视图 0 封邮件 (Inbox Zero 引导)
    SkeletonView --> EmptySearchMiss: 检索无匹配结果 (一键清空筛选)
    SkeletonView --> ReadyList: 列表加载成功
    SkeletonView --> ErrorState: BFF/网络异常 (展示重试按钮)

    ReadyList --> OptimisticAction: 归档 / 删除 / 标已读
    OptimisticAction --> ReadyList: API 200 确认 + 5秒「撤销 Undo」Toast
    OptimisticAction --> RollbackToast: API 失败 -> 自动回滚状态并提示错误
```

### 4.2 SSE 实时新邮件推送状态机

```mermaid
stateDiagram-v2
    [*] --> Connecting: 建立 /api/mail/events (EventSource)
    Connecting --> Connected: 收到 heartbeat / hello 事件
    Connecting --> Reconnecting: 连接失败 / 隧道抖动

    Connected --> NewMailBanner: 收到 email.created 事件
    note right of NewMailBanner
      若列表在顶部且未滚动：平滑插入顶部并轻微高亮 2s；
      若用户正在向下翻阅：不强行跳动滚动条，顶部显示「N 封新邮件 · 点击查看」胶囊；
      同步更新左侧全部/对应域名未读角标 + 可选浏览器桌面通知
    end note
    NewMailBanner --> Connected: 用户点击查看或自动合并

    Connected --> Reconnecting: 心跳超时 (>45s) 或家庭宽带断网
    Reconnecting --> Connected: 指数退避重连成功 (2s→5s→15s→30s) 并自动增量拉取遗漏邮件
    Reconnecting --> PollingFallback: 连续失败 ≥5 次 -> 降级为 30s 轮询，顶栏显示柔和黄条「实时推送重连中」
    PollingFallback --> Connected: 手动点击重连或探测恢复
```

### 4.3 域名 DNS 巡检红 / 黄 / 绿三态状态机

| 状态 | 视觉标识 | 判定规则 | 用户可执行操作 |
| :--- | :---: | :--- | :--- |
| **红灯（未就绪 / Error）** | 🔴 红色徽章 + 缺失项高亮 | 任一**必需项**（`MX`、`SPF`、`DKIM`）缺失或解析值错误 | 禁用该域名发信与建号启用；逐项展示「期望值 vs 实际查询值」及修复指引；提供「重新检测」 |
| **黄灯（部分就绪 / Warning）** | 🟡 琥珀徽章 + 建议优化提示 | 必需项（`MX` + `SPF` + `DKIM`）全部通过，但 **推荐项**（`DMARC` 仍为 `p=none`/未配、或 `Custom MAIL FROM` 未配）待完善，或刚修改 DNS 处于 TTL 传播校验期 | **允许启用日常收发信**，同时给出送达率优化建议卡片（如「配置 Custom MAIL FROM 消除代发字样」） |
| **绿灯（全绿健康 / Healthy）** | 🟢 翠绿徽章 | `MX`、`SPF`、`DKIM`、`DMARC`、`Custom MAIL FROM` 全部校验通过 | 正常启用全部功能；后台每 6 小时低频巡检，仅在记录意外被改坏时降级并通知管理员 |

```mermaid
stateDiagram-v2
    [*] --> DraftDomain: 添加域名（记录已生成）
    DraftDomain --> RedError: 首次 DNS 检测发现 MX/SPF/DKIM 缺失
    RedError --> Checking: 点击「立即复检」或定时轮询
    Checking --> RedError: 必需项仍未通过
    Checking --> YellowWarn: MX+SPF+DKIM 通过，DMARC/MAIL FROM 待完善
    Checking --> GreenHealthy: 全部 5 项通过

    YellowWarn --> Checking: 补全推荐记录后复检
    YellowWarn --> GreenHealthy: 推荐项全部生效
    GreenHealthy --> RedError: 后台定时巡检发现记录被误删/篡改（发站内告警）
```

### 4.4 邮箱账号生命周期与停用策略状态机

```mermaid
stateDiagram-v2
    [*] --> Active: 创建账号 (Stalwart 建号 + VPS 白名单同步成功)
    Active --> SyncPending: 创建/修改但 VPS 暂时不可达
    SyncPending --> Active: 后台重试白名单同步成功（列表显示「白名单待同步」黄标）

    Active --> SuspendedReject: 管理员选择「直接拒收 (Reject)」
    Active --> SuspendedArchive: 管理员选择「只读归档 (Read-Only Archive)」

    SuspendedReject --> Active: 管理员点击「恢复启用」（重开 Stalwart + 写回白名单）
    SuspendedArchive --> Active: 管理员点击「恢复启用」

    SuspendedReject --> Deleted: 二次输入邮箱名确认「永久删除」（清理磁盘邮件，不可逆）
    SuspendedArchive --> Deleted: 二次输入邮箱名确认「永久删除」
```

---

## 5. 键盘快捷键与命令面板规范

借鉴 Linear / Superhuman 的高效键盘流，所有单键快捷键在输入框（`input`、`textarea`、Tiptap `contenteditable`）聚焦时自动暂停：

| 快捷键 | 作用域 | 动作说明 |
| :--- | :--- | :--- |
| `Cmd/Ctrl + K` | 全局 | 打开命令面板（快速切换域名、跳转管理台、切换深浅主题、搜索邮件） |
| `c` | 邮件工作台 | 打开新写信窗口 |
| `/` | 邮件工作台 | 聚焦顶部全局搜索框 |
| `j` / `k` 或 `↓` / `↑` | 邮件列表 | 选择下一封 / 上一封邮件 |
| `Enter` | 邮件列表 | 打开/聚焦当前邮件正文 |
| `r` / `a` / `f` | 读信区 | 回复 / 回复全部 / 转发 |
| `e` | 列表 / 读信 | 归档当前邮件 |
| `#` | 列表 / 读信 | 移至回收站 |
| `u` | 列表 / 读信 | 标记为未读 / 已读切换 |
| `s` | 列表 / 读信 | 星标 / 取消星标 |
| `g` 然后 `u` | 全局 | 跳转至「全部收件箱（Unified Inbox）」 |
| `g` 然后 `d` | 管理员 | 跳转至「域名管理台」 |
| `Cmd/Ctrl + Enter` | 写信弹窗 | 发送当前邮件 |
| `?` | 全局 | 弹出快捷键速查表 |

---

## 6. 移动端与平板响应式适配规范

| 断点区间 | 设备形态 | 导航结构 | 邮件工作台表现 | 管理后台表现 |
| :--- | :--- | :--- | :--- | :--- |
| `≥ 1280px` (`xl`) | 桌面宽屏 | 固定左栏 (`240px`) | 完整三栏视图（左导航 + 中列表 + 右读信）或极简两栏 | 完整数据表格 + 右侧滑出详情/建号抽屉 |
| `768px – 1279px` (`md–lg`) | 平板 / 窄笔记本 | 可折叠图标栏 (`64px`) + 悬停/点击展开 | 两栏视图（邮件列表 + 读信区），点击返回键切回列表 | 表格隐藏次要列，操作收进溢出菜单 |
| `< 768px` (`sm`) | 手机端 | 顶部精简标题栏 + 左侧滑抽屉（切域名/文件夹）+ 底部 Tab（收件箱 / 搜索 / 写信 / 管理） | 单栏堆栈导航：列表页 → 点击进入 `/mail/thread/[id]` 全屏读信；支持左滑归档 / 右滑标未读 | 表格自动转换为**卡片列表**；DNS 记录值支持折叠换行与大按钮一键复制 |
