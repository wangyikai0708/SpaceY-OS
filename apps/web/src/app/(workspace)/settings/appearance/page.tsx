'use client';

import React, { useState } from 'react';
import { Palette, RotateCcw, Save } from 'lucide-react';
import { useCurrentUser } from '@/components/layout/workspace-shell';
import { useTheme } from '@/components/theme/theme-provider';
import { Button } from '@/components/ui/button';
import { DomainBadge } from '@/components/ui/domain-badge';
import { Input } from '@/components/ui/input';
import { bffRequest, BffClientError } from '@/lib/api/client';
import { DEFAULT_APPEARANCE_CONFIG, type AppearanceConfig } from '@/lib/contracts';

export default function AppearanceSettingsPage() {
  const user = useCurrentUser();
  const isAdmin = user.role === 'owner' || user.role === 'admin';
  const { appearance, setAppearance } = useTheme();

  const [draft, setDraft] = useState<AppearanceConfig>(appearance);
  const [scope, setScope] = useState<'personal' | 'workspace'>('personal');
  const [customHex, setCustomHex] = useState(
    draft.accent.startsWith('#') ? draft.accent : '#141517',
  );
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const patchDraft = (patch: Partial<AppearanceConfig>) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    setAppearance(next);
  };

  const handleReset = () => {
    setDraft(DEFAULT_APPEARANCE_CONFIG);
    setAppearance(DEFAULT_APPEARANCE_CONFIG);
  };

  const handleSave = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const payload = {
        scope,
        mode: draft.mode,
        accent: draft.accent,
        domainBadgeStyle: draft.domainBadgeStyle,
        layout: draft.layout,
        density: draft.density,
        radius: draft.radius,
        ...(scope === 'workspace' && isAdmin ? { workspaceBrand: draft.workspaceBrand } : {}),
      };
      const res = await bffRequest<{ effective: AppearanceConfig }>('/api/settings/appearance', {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      setAppearance(res.data.effective);
      setDraft(res.data.effective);
      setFeedback({
        type: 'ok',
        text:
          scope === 'workspace'
            ? '已保存为全站默认外观与品牌白标配置'
            : '个人主题与布局偏好已持久化保存',
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '保存主题配置失败',
      });
    } finally {
      setSaving(false);
    }
  };

  const chipClass = (active: boolean) =>
    `rounded-pill border px-3.5 py-1.5 text-xs font-medium transition-all ${
      active
        ? 'border-primary bg-primary text-primary-foreground shadow-sm'
        : 'border-border bg-surface-subtle text-foreground/80 hover:bg-background'
    }`;

  return (
    <div className="space-y-5 p-5 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-foreground">主题与品牌自定义中心</h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            默认锁定 Monochrome Noir 黑白灰微透雾感大圆角单色系；所有调整实时注入 CSS Variables 预览
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={handleReset}>
            <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>恢复默认黑白灰</span>
          </Button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={saving}>
            <Save className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>{saving ? '保存中...' : '保存配置'}</span>
          </Button>
        </div>
      </div>

      {isAdmin && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setScope('personal')}
            className={chipClass(scope === 'personal')}
          >
            仅保存为我的个人偏好
          </button>
          <button
            type="button"
            onClick={() => setScope('workspace')}
            className={chipClass(scope === 'workspace')}
          >
            保存为全站默认（含品牌白标）
          </button>
        </div>
      )}

      {feedback && (
        <div
          className={`rounded-card border px-4 py-3 text-xs ${
            feedback.type === 'ok'
              ? 'border-status-success-fg/20 bg-status-success-bg text-status-success-fg'
              : 'border-status-danger-fg/20 bg-status-danger-bg text-status-danger-fg'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {/* Left: Controls */}
        <div className="surface-card space-y-5 p-5">
          <div>
            <div className="mb-2 text-xs font-semibold text-foreground">外观模式</div>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { key: 'light', label: '浅色雾感黑白灰（默认）' },
                  { key: 'dark', label: '深色曜石黑白灰' },
                  { key: 'system', label: '跟随系统' },
                ] as const
              ).map((m) => (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => patchDraft({ mode: m.key })}
                  className={chipClass(draft.mode === m.key)}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="mb-2 text-xs font-semibold text-foreground">主激活强调色</div>
            <div className="flex flex-wrap items-center gap-2">
              {[
                { key: 'monochrome', label: 'Monochrome 黑白灰' },
                { key: 'indigo', label: 'Indigo 靛蓝' },
                { key: 'emerald', label: 'Emerald 翡翠绿' },
                { key: 'amber', label: 'Amber 琥珀金' },
              ].map((a) => (
                <button
                  key={a.key}
                  type="button"
                  onClick={() => patchDraft({ accent: a.key })}
                  className={chipClass(draft.accent === a.key)}
                >
                  {a.label}
                </button>
              ))}
              <label className="inline-flex items-center gap-1.5 rounded-pill border border-border bg-surface-subtle px-2.5 py-1 text-xs">
                <input
                  type="color"
                  value={customHex}
                  onChange={(e) => {
                    setCustomHex(e.target.value);
                    patchDraft({ accent: e.target.value });
                  }}
                  className="h-4 w-4 cursor-pointer rounded-full border-0 bg-transparent"
                />
                <span>自定义</span>
              </label>
            </div>
          </div>

          <div>
            <div className="mb-2 text-xs font-semibold text-foreground">多域名徽章风格</div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => patchDraft({ domainBadgeStyle: 'mono_dot' })}
                className={chipClass(draft.domainBadgeStyle === 'mono_dot')}
              >
                纯白胶囊 + 6px 彩色圆点（默认）
              </button>
              <button
                type="button"
                onClick={() => patchDraft({ domainBadgeStyle: 'tinted_pill' })}
                className={chipClass(draft.domainBadgeStyle === 'tinted_pill')}
              >
                柔彩填充胶囊
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <div className="mb-2 text-xs font-semibold text-foreground">圆角体系</div>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { key: 'soft_pill', label: '圆润大圆角' },
                    { key: 'balanced', label: '适中圆角' },
                    { key: 'sharp', label: '克制微圆角' },
                  ] as const
                ).map((r) => (
                  <button
                    key={r.key}
                    type="button"
                    onClick={() => patchDraft({ radius: r.key })}
                    className={chipClass(draft.radius === r.key)}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="mb-2 text-xs font-semibold text-foreground">信息密度</div>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { key: 'compact', label: '紧凑' },
                    { key: 'comfortable', label: '舒适' },
                    { key: 'spacious', label: '宽松' },
                  ] as const
                ).map((d) => (
                  <button
                    key={d.key}
                    type="button"
                    onClick={() => patchDraft({ density: d.key })}
                    className={chipClass(draft.density === d.key)}
                  >
                    {d.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div>
            <div className="mb-2 text-xs font-semibold text-foreground">邮件工作台布局（T7 共用）</div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => patchDraft({ layout: 'three_pane' })}
                className={chipClass(draft.layout === 'three_pane')}
              >
                标准三栏视图（默认）
              </button>
              <button
                type="button"
                onClick={() => patchDraft({ layout: 'minimal_list' })}
                className={chipClass(draft.layout === 'minimal_list')}
              >
                极简两栏列表
              </button>
            </div>
          </div>

          {isAdmin && scope === 'workspace' && (
            <div className="space-y-3 border-t border-border pt-4">
              <div className="text-xs font-semibold text-foreground">全站品牌白标设置</div>
              <div className="space-y-1.5">
                <label className="block text-[11px] text-muted-foreground">工作区显示名称</label>
                <Input
                  value={draft.workspaceBrand?.appName ?? 'SpaceY Mail'}
                  onChange={(e) =>
                    patchDraft({
                      workspaceBrand: {
                        appName: e.target.value,
                        logoUrl: draft.workspaceBrand?.logoUrl ?? null,
                        loginSubtitle: draft.workspaceBrand?.loginSubtitle ?? '',
                      },
                    })
                  }
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-[11px] text-muted-foreground">登录页欢迎语</label>
                <Input
                  value={draft.workspaceBrand?.loginSubtitle ?? ''}
                  onChange={(e) =>
                    patchDraft({
                      workspaceBrand: {
                        appName: draft.workspaceBrand?.appName ?? 'SpaceY Mail',
                        logoUrl: draft.workspaceBrand?.logoUrl ?? null,
                        loginSubtitle: e.target.value,
                      },
                    })
                  }
                />
              </div>
            </div>
          )}
        </div>

        {/* Right: Live WYSIWYG Preview */}
        <div className="surface-card flex flex-col justify-between space-y-4 p-5">
          <div>
            <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-foreground">
              <Palette className="h-4 w-4" strokeWidth={1.5} />
              <span>实时微缩预览（所见即所得）</span>
            </div>

            <div className="rounded-panel border border-border bg-canvas p-3">
              <div className="frosted-panel space-y-3 p-4">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-bold tracking-tight">
                    {draft.workspaceBrand?.appName || 'SpaceY Mail'}
                  </span>
                  <span className="rounded-pill bg-primary px-3 py-1 text-[11px] font-semibold text-primary-foreground">
                    主激活胶囊
                  </span>
                </div>

                <div className="flex flex-wrap gap-2">
                  <DomainBadge domainName="brandA.com" badgeColor="violet" />
                  <DomainBadge domainName="brandB.com" badgeColor="sky" />
                  <DomainBadge domainName="spacey.io" badgeColor="emerald" />
                  <DomainBadge domainName="noir.dev" badgeColor="obsidian" />
                </div>

                <div className="surface-card space-y-1.5 p-3">
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span>Alice &lt;alice@client.io&gt;</span>
                    <span className="tabular-nums-strict text-[11px] text-muted-foreground">
                      10:42
                    </span>
                  </div>
                  <div className="text-xs text-foreground/85">
                    Q4 品牌官网改版视觉稿确认 · 多域名自建邮箱交付
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    当前配置：{draft.mode} / {draft.accent} / {draft.radius} / {draft.density}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <p className="text-[11px] leading-relaxed text-muted-foreground">
            配置持久化在 PostgreSQL <code className="font-mono">workspace_settings</code> 与{' '}
            <code className="font-mono">workspace_users.appearance_override</code>，并由 RootLayout 与
            ThemeProvider 运行时自动同步至 <code className="font-mono">documentElement</code>。
          </p>
        </div>
      </div>
    </div>
  );
}
