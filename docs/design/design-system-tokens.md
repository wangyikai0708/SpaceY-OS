# SpaceY-OS Design System & Tokens 规范（黑白灰极简大圆角版）

本规范基于产品经理确认的视觉方向（**黑白灰单色系 + 柔雾浮层层级 + 圆润大圆角组件框 + 几何现代无衬线字体 + 1.5px 单色线性图标**），定义 SpaceY-OS 自定义 Web 邮箱前端的 Tailwind CSS 变量体系、主题与密度定制机制、多域名徽章配色规则以及面向 T6/T7 的组件清单。

---

## 1. 设计语言与视觉气质（已定稿基准）

- **色彩哲学（Monochrome Noir）**：
  - **外层画布**：柔和冷调雾灰（`#E2E5EA`），衬托浮起的功能面板。
  - **功能浮层面板**：微透雾感浅灰白渐变（`#F6F7F9 → #ECEEF2`），外边缘配 `1px solid rgba(255,255,255,0.88)` 柔和高光描边与极轻漫反射阴影（`0 12px 32px rgba(15, 23, 42, 0.06)`），呈现克制精致的实体卡片层次。
  - **主次激活层级（核心特征）**：
    - **一级导航 / 主操作激活态**：**纯墨黑胶囊**（`#141517` 背景 + `#FFFFFF` 纯白文字与图标），视觉焦点干脆利落。
    - **二级子项 / 列表卡片激活态**：**纯白浮起胶囊/圆角卡**（`#FFFFFF` 背景 + `#141517` 深炭黑文字 + 极轻投影），与雾灰底板拉开清晰层级。
    - **未读计数徽章**：紧凑型**纯黑圆点数字徽章**（`20px × 20px` 圆形、`#141517` 背景、`#FFFFFF` 等宽数字）。
    - **层级树连接线**：域名展开其下邮箱账号时，左侧采用 `1px` 极细中性灰竖线（`#CBD0D8`）串联子项，结构一目了然。
- **圆润组件框规范（Soft Rounded / Pill Hierarchy）**：
  - 外层大容器 / 独立浮层分栏：`24px`（`1.5rem`）
  - 内部功能卡片 / 弹窗 / 邮件正文沙箱框 / 表格容器：`16px – 20px`（`1rem – 1.25rem`）
  - 导航激活项 / 主次按钮 / 搜索框 / 标签徽章 / 切换 Tab：**全胶囊 `9999px`**
- **定制扩展能力**：全部视觉参数由 CSS Custom Properties 驱动，默认锁定 **黑白灰 + 大圆角 + 三栏视图**；同时保留深色模式、极简列表、布局密度及其他可选强调色 Preset，用户随时可在 `/settings/appearance` 调整。

---

## 2. CSS 变量体系（Tailwind CSS + shadcn/ui 兼容）

### 2.1 默认黑白灰单色系（Light & Dark）

```css
:root {
  /* 画布与浮层表面（微透雾感黑白灰） */
  --canvas: 216 14% 89%;              /* 外层柔和雾灰画布 #DFE3E8 */
  --surface-panel-top: 220 20% 97%;   /* 浮层面板顶部 #F6F7F9 */
  --surface-panel-bot: 220 14% 94%;   /* 浮层面板底部 #ECEEF2 */
  --background: 0 0% 100%;            /* 纯白内容/子项激活面 #FFFFFF */
  --surface-subtle: 220 16% 96%;      /* 柔和灰底控件 #F3F4F6 */
  --surface-elevated: 0 0% 100%;      /* 弹窗 / 悬浮写信卡片 */

  /* 文字与图标层级 */
  --foreground: 220 10% 9%;           /* 纯炭黑主文字 #141517 */
  --muted: 220 14% 93%;               /* 悬浮柔和灰 #EAECEF */
  --muted-foreground: 220 9% 46%;     /* 冷静中性灰辅助字 #6D737E */

  /* 描边与树连接线 */
  --border: 220 13% 88%;              /* 细微分割线 #DDE0E6 */
  --border-highlight: 0 0% 100%;      /* 浮层 1px 白色柔光边 */
  --border-strong: 220 12% 80%;       /* 聚焦/悬浮加强边 */
  --tree-line: 220 12% 82%;           /* 域名→账号树 1px 竖线 #CBD0D8 */
  --ring: 220 10% 9%;

  /* 默认主激活色（纯墨黑 Monochrome Noir） */
  --primary: 220 10% 9%;              /* #141517 */
  --primary-foreground: 0 0% 100%;    /* #FFFFFF */

  /* 语义状态色（低饱和高级克制，仅用于 DNS 巡检/验签/风险告警） */
  --status-success-bg: 145 45% 94%;
  --status-success-fg: 152 62% 24%;
  --status-warning-bg: 42 82% 93%;
  --status-warning-fg: 32 82% 29%;
  --status-danger-bg: 0 76% 95%;
  --status-danger-fg: 0 68% 40%;

  /* 默认圆润大圆角体系 */
  --radius-panel: 1.5rem;             /* 24px 外层大面板 */
  --radius-card: 1.125rem;            /* 18px 卡片/弹窗/列表项 */
  --radius-control: 0.875rem;         /* 14px 输入框/次级组件框 */
  --radius-pill: 9999px;              /* 全胶囊：导航激活项、按钮、搜索框、徽章 */

  /* 默认布局与密度（三栏 + 舒适） */
  --mail-row-py: 0.75rem;
  --mail-list-width: 23.5rem;
}

[data-theme="dark"] {
  --canvas: 220 14% 5%;               /* #0B0C0E */
  --surface-panel-top: 220 12% 10%;   /* #16181D */
  --surface-panel-bot: 220 12% 8%;    /* #121418 */
  --background: 220 12% 13%;          /* 纯白胶囊在深色下转为高级深炭灰浮层 #1E2128 */
  --surface-subtle: 220 12% 11%;
  --surface-elevated: 220 12% 14%;
  --foreground: 220 14% 96%;          /* #F3F4F6 */
  --muted: 220 11% 16%;
  --muted-foreground: 220 9% 60%;     /* #8E95A2 */
  --border: 220 10% 19%;
  --border-highlight: 220 10% 24%;
  --border-strong: 220 10% 28%;
  --tree-line: 220 10% 26%;

  /* 深色模式下主激活胶囊反转为纯白亮胶囊 + 纯黑文字 */
  --primary: 0 0% 96%;                /* #F5F5F7 */
  --primary-foreground: 220 10% 9%;   /* #141517 */

  --status-success-bg: 152 38% 15%;
  --status-success-fg: 145 64% 68%;
  --status-warning-bg: 38 45% 16%;
  --status-warning-fg: 44 88% 68%;
  --status-danger-bg: 0 46% 17%;
  --status-danger-fg: 0 80% 74%;
}
```

### 2.2 可选主题扩展 Preset（保留高度自定义能力）

```css
/* 默认黑白灰单色系（已定稿） */
[data-accent="monochrome"] { --primary: 220 10% 9%; --primary-foreground: 0 0% 100%; }
[data-theme="dark"][data-accent="monochrome"] { --primary: 0 0% 96%; --primary-foreground: 220 10% 9%; }

/* 可选扩展强调色（用户可在 /settings/appearance 自主切换） */
[data-accent="indigo"]  { --primary: 239 84% 60%; --primary-foreground: 0 0% 100%; }
[data-accent="emerald"] { --primary: 160 84% 34%; --primary-foreground: 0 0% 100%; }
[data-accent="amber"]   { --primary: 28 92% 48%;  --primary-foreground: 0 0% 100%; }

/* 布局密度 */
[data-density="compact"]     { --mail-row-py: 0.45rem; }
[data-density="comfortable"] { --mail-row-py: 0.75rem; }
[data-density="spacious"]    { --mail-row-py: 1.05rem; }

/* 圆角风格（默认 soft_pill 圆润大圆角） */
[data-radius="soft_pill"] { --radius-panel: 1.5rem; --radius-card: 1.125rem; --radius-control: 0.875rem; }
[data-radius="balanced"]  { --radius-panel: 1rem;   --radius-card: 0.75rem;  --radius-control: 0.5rem; }
[data-radius="sharp"]     { --radius-panel: 0.5rem; --radius-card: 0.375rem; --radius-control: 0.25rem; }
```

---

## 3. 字体与线性图标规范（对齐参考图质感）

### 3.1 字体栈（Typography）
参考图采用干净、字腔舒展、偏几何人文感的无衬线字体，中英文混排推荐方案：
- **西文主字体**：`"Plus Jakarta Sans", "Inter"`（通过 `next/font/google` 本地自托管加载，零外部请求延迟；圆润几何字腔与大圆角组件完美契合）
- **中文主字体**：`"PingFang SC", "HarmonyOS Sans SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`
- **等宽字体（DNS 记录 / 邮件头）**：`"JetBrains Mono", ui-monospace, SFMono-Regular, monospace`
- **字重与字距**：
  - 品牌/模块主标题：`16px – 18px`，`font-weight: 650`，`letter-spacing: -0.02em`
  - 导航菜单项：`13.5px`，常规 `font-weight: 480`，选中态 `font-weight: 550`
  - 邮件列表发件人：`13.5px`（未读 `650`，已读 `450`）；时间使用 `font-variant-numeric: tabular-nums`
  - 正文与辅助信息：`13px / 1.6`（阅读舒适、留白克制）

### 3.2 图标规范（Iconography）
- 统一采用 **`lucide-react`** 线性图标，全局参数固定为 **`strokeWidth={1.5}`**、圆润端点（`strokeLinecap="round"` / `strokeLinejoin="round"`），不混用实心粗重图标或花哨彩色 Emoji。
- 品牌角标支持四芒星极简几何符号（`✦`）或管理员在 `/settings/appearance` 上传自定义单色 SVG Logo。

---

## 4. 黑白灰体系下的多域名徽章配色规范

为确保整个页面保持纯粹克制的 **黑白灰单色美学**，同时在「全部收件箱（Unified Inbox）」中一眼识别不同域名来信，域名徽章默认采用 **「纯白/雾灰全胶囊 + 细描边 + 6px 彩色品牌圆点」** 风格（亦可在设置中切换为「柔彩填充徽章」）：

| 预设色键 | 名称 | 6px 品牌实心点 | 默认单色胶囊（浅色 / 深色） | 可选柔彩模式（浅色底 / 字） |
| :--- | :--- | :---: | :--- | :--- |
| `violet` | 品牌紫（默认 1） | `#7C3AED` | 白底 `#FFFFFF` + `#E4E6EB` 细边 + `#1F2329` 字 / 深色 `#22252C` 底 + `#E5E7EB` 字 | `#F3E8FF` / `#6D28D9` |
| `sky` | 晴空蓝（默认 2） | `#0284C7` | 同上（仅左侧 6px 实心圆点着色，保持界面纯净） | `#E0F2FE` / `#0369A1` |
| `emerald` | 翡翠绿（默认 3） | `#059669` | 同上 | `#D1FAE5` / `#047857` |
| `amber` | 琥珀金 | `#D97706` | 同上 | `#FEF3C7` / `#B45309` |
| `rose` | 珊瑚玫红 | `#E11D48` | 同上 | `#FFE4E6` / `#BE123C` |
| `teal` | 青瓷青 | `#0D9488` | 同上 | `#CCFBF1` / `#0F766E` |
| `orange` | 活力橙 | `#EA580C` | 同上 | `#FFEDD5` / `#C2410C` |
| `obsidian` | 纯黑单色 | `#141517` | 纯黑白灰模式（纯黑/浅灰圆点，极致单色） | `#F1F5F9` / `#141517` |

---

## 5. 组件清单与前端工程目录规划（面向 T6 / T7）

### 5.1 推荐前端目录结构（`apps/web/src/`）

```text
apps/web/src/
├── app/
│   ├── (auth)/login/page.tsx
│   ├── (auth)/login/mfa/page.tsx
│   ├── (workspace)/mail/page.tsx
│   ├── (workspace)/mail/thread/[threadId]/page.tsx
│   ├── (workspace)/admin/overview/page.tsx
│   ├── (workspace)/admin/domains/page.tsx
│   ├── (workspace)/admin/domains/new/page.tsx
│   ├── (workspace)/admin/domains/[domainId]/page.tsx
│   ├── (workspace)/admin/mailboxes/page.tsx
│   ├── (workspace)/admin/audit/page.tsx
│   ├── (workspace)/settings/appearance/page.tsx
│   ├── (workspace)/settings/signatures/page.tsx
│   ├── (workspace)/settings/security/page.tsx
│   └── api/                        # Next.js BFF Route Handlers
├── components/
│   ├── ui/                         # shadcn/ui 原子组件（统一定制大圆角与黑白灰 Token）
│   ├── layout/                     # FloatingShell, IconRail, TreeSidebar, CommandPalette, MobileNav
│   ├── mail/                       # UnifiedInbox, MailList, SafeHtmlViewer, TiptapComposer
│   ├── admin/                      # DnsHealthWizard, MailboxDrawer, SuspendPolicyDialog
│   └── theme/                      # ThemeProvider, AppearanceCustomizer
└── lib/
    ├── api/                        # 强类型 BFF 客户端与 Zod Schema
    ├── sanitize/                   # DOMPurify 清洗与外链图片拦截工具
    └── shortcuts/                  # 快捷键注册表
```

### 5.2 shadcn/ui 基础组件清单

| 分组 | 组件列表 | 视觉定制要点 |
| :--- | :--- | :--- |
| **导航与命令** | `Command` (cmdk), `DropdownMenu`, `Tabs`, `Breadcrumb`, `Sheet` | 浮层统一 `rounded-[20px]`，选中项用全胶囊 `rounded-full` 黑/白高亮 |
| **表单与输入** | `Button`, `Input`, `Textarea`, `Select`, `Switch`, `RadioGroup`, `Slider`, `InputOTP` | 按钮/搜索框 `rounded-full`，常规输入框 `rounded-[14px]` |
| **数据展示** | `Table` (TanStack Table), `Badge`, `Avatar`, `Progress`, `Skeleton`, `ScrollArea`, `Resizable` | 表格外框 `rounded-[18px]`，未读计数用纯黑圆形胶囊 |
| **反馈与浮层** | `Dialog`, `AlertDialog`, `Popover`, `Tooltip`, `Toast` (Sonner), `Alert` | 弹窗统一 `rounded-[24px]` + 柔和弥散阴影，Toast 使用纯黑圆角胶囊 |

### 5.3 核心业务复合组件规范

1. **`<FloatingShell />` + `<IconRail />` + `<TreeSidebar />`（参考图结构落地方案）**
   - 外层采用雾灰画布 + `12px` 留白间隙，承载三个独立 `rounded-[24px]` 浮层容器：极简窄图标轨（`56px`，桌面可折叠）+ 导航树面板（`220px`）+ 三栏业务主面板（列表 + 读信）。
   - 域名与子邮箱展开时通过 CSS `border-left: 1px solid var(--tree-line)` 呈现参考图同款极简树形引导线。
2. **`<SafeHtmlViewer />`（安全读信组件）**
   - 经 **DOMPurify** 严格清洗，默认拦截外链跟踪图片并在顶部展示圆角安全横幅；正文渲染于 `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" srcdoc={...} />`（禁止 `allow-scripts` 与 `allow-same-origin`）。
3. **`<TiptapComposer />`（富文本写信与身份联动组件）**
   - 浮动圆角写信卡（`rounded-[22px]`），支持 Markdown 快捷输入、草稿 3 秒防抖保存、25 MiB 附件校验；切换 `From` 身份自动替换签名区块。
4. **`<DomainBadge />`（单色优先域名徽章）**
   - 默认白底全胶囊 + 6px 品牌色点，悬停提示完整收件邮箱；支持切换为柔彩填充模式。
5. **`<DnsHealthWizard />` & `<AccountSuspendDialog />`**
   - DNS 红/黄/绿三态巡检卡片（必需项未通前锁定发信）与账号停用双策略卡片（「只读归档」vs「直接拒收 550」）。
