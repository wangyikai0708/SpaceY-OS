'use client';

import React, { useMemo, useState } from 'react';
import { Globe, Inbox, Keyboard, Moon, Palette, PenSquare, Search, Sun, Users } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import type { CurrentUser } from '@/lib/contracts';
import { SHORTCUT_HELP_ITEMS } from '@/lib/shortcuts/mail-shortcuts';
import { resolveDomainColor } from '@/lib/utils';

export function ShortcutsHelpModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="键盘快捷键速查表"
      description="在输入框或富文本写信器聚焦时，单键快捷键会自动屏蔽避免冲突。"
      className="max-w-xl"
    >
      <div className="divide-y divide-border rounded-card border border-border bg-background">
        {SHORTCUT_HELP_ITEMS.map((item) => (
          <div
            key={item.keys}
            className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
          >
            <div className="min-w-0">
              <div className="font-medium text-foreground">{item.description}</div>
              <div className="text-[10px] text-muted-foreground">{item.scope}</div>
            </div>
            <kbd className="shrink-0 rounded-pill border border-border bg-surface-subtle px-2.5 py-1 font-mono text-[11px] font-semibold text-foreground">
              {item.keys}
            </kbd>
          </div>
        ))}
      </div>
    </Modal>
  );
}

export interface CommandPaletteAction {
  id: string;
  label: string;
  subtitle?: string;
  dotColor?: string;
  icon?: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  onSelect: () => void;
}

export function CommandPaletteModal({
  open,
  onClose,
  user,
  resolvedTheme,
  onToggleTheme,
  onCompose,
  onNavigate,
  onOpenShortcuts,
}: {
  open: boolean;
  onClose: () => void;
  user: CurrentUser;
  resolvedTheme: 'light' | 'dark';
  onToggleTheme: () => void;
  onCompose: () => void;
  onNavigate: (href: string) => void;
  onOpenShortcuts: () => void;
}) {
  const [query, setQuery] = useState('');
  const isAdmin = user.role === 'owner' || user.role === 'admin';

  const actions = useMemo<CommandPaletteAction[]>(() => {
    const list: CommandPaletteAction[] = [
      {
        id: 'compose',
        label: '写新邮件',
        subtitle: '打开富文本写信器 (c)',
        icon: PenSquare,
        onSelect: () => {
          onClose();
          onCompose();
        },
      },
      {
        id: 'unified',
        label: '切换至全部收件箱（Unified Inbox）',
        subtitle: '聚合全部授权域名来信 (g u)',
        icon: Inbox,
        onSelect: () => {
          onClose();
          onNavigate('/mail?scope=unified&folder=inbox');
        },
      },
      {
        id: 'theme',
        label: resolvedTheme === 'dark' ? '切换至浅色雾感黑白灰模式' : '切换至深色曜石黑白灰模式',
        subtitle: '立即切换外观模式',
        icon: resolvedTheme === 'dark' ? Sun : Moon,
        onSelect: () => {
          onClose();
          onToggleTheme();
        },
      },
      {
        id: 'appearance',
        label: '主题与品牌自定义中心',
        subtitle: '/settings/appearance',
        icon: Palette,
        onSelect: () => {
          onClose();
          onNavigate('/settings/appearance');
        },
      },
      {
        id: 'shortcuts',
        label: '查看键盘快捷键速查表',
        subtitle: '按 ? 随时呼出',
        icon: Keyboard,
        onSelect: () => {
          onClose();
          onOpenShortcuts();
        },
      },
    ];

    const seenDomains = new Set<string>();
    for (const mbx of user.authorizedMailboxes) {
      if (!seenDomains.has(mbx.domainId)) {
        seenDomains.add(mbx.domainId);
        list.push({
          id: `dom:${mbx.domainId}`,
          label: `按域名查看：${mbx.domainName}`,
          subtitle: '切换至该域名聚合视图',
          dotColor: resolveDomainColor(mbx.badgeColor).dotHex,
          onSelect: () => {
            onClose();
            onNavigate(`/mail?scope=domain:${mbx.domainId}&folder=inbox`);
          },
        });
      }
      list.push({
        id: `mbx:${mbx.id}`,
        label: `切换邮箱：${mbx.address}`,
        subtitle: mbx.displayName,
        dotColor: resolveDomainColor(mbx.badgeColor).dotHex,
        onSelect: () => {
          onClose();
          onNavigate(`/mail?scope=mailbox:${mbx.id}&folder=inbox`);
        },
      });
    }

    if (isAdmin) {
      list.push(
        {
          id: 'admin-domains',
          label: '进入多域名与 DNS 绿灯巡检台',
          subtitle: '/admin/domains (g d)',
          icon: Globe,
          onSelect: () => {
            onClose();
            onNavigate('/admin/domains');
          },
        },
        {
          id: 'admin-mailboxes',
          label: '进入邮箱账号与别名管理',
          subtitle: '/admin/mailboxes',
          icon: Users,
          onSelect: () => {
            onClose();
            onNavigate('/admin/mailboxes');
          },
        },
      );
    }

    return list;
  }, [user, isAdmin, resolvedTheme, onClose, onCompose, onNavigate, onToggleTheme, onOpenShortcuts]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) || (a.subtitle ?? '').toLowerCase().includes(q),
    );
  }, [actions, query]);

  return (
    <Modal open={open} onClose={onClose} title="全局命令面板" className="max-w-lg">
      <div className="space-y-3">
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            strokeWidth={1.5}
          />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入命令、域名或邮箱地址..."
            className="h-10 w-full rounded-pill border border-border bg-surface-subtle pl-9 pr-4 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:bg-background focus:outline-none"
          />
        </div>

        <div className="max-h-72 space-y-1 overflow-y-auto">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">未找到匹配指令</div>
          ) : (
            filtered.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={item.onSelect}
                  className="flex w-full items-center justify-between gap-3 rounded-pill px-3.5 py-2 text-left transition-colors hover:bg-muted"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    {item.dotColor ? (
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: item.dotColor }}
                      />
                    ) : Icon ? (
                      <Icon className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                    ) : null}
                    <span className="truncate text-xs font-medium text-foreground">
                      {item.label}
                    </span>
                  </span>
                  {item.subtitle && (
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {item.subtitle}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </Modal>
  );
}
