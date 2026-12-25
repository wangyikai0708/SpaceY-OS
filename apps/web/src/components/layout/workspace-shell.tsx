'use client';

import React, { createContext, useContext, useMemo, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Globe,
  Inbox,
  LogOut,
  Mail,
  Megaphone,
  Menu,
  Moon,
  Palette,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { useTheme } from '@/components/theme/theme-provider';
import { bffRequest } from '@/lib/api/client';
import type { CurrentUser } from '@/lib/contracts';
import { cn, resolveDomainColor } from '@/lib/utils';

const CurrentUserContext = createContext<CurrentUser | null>(null);

export function useCurrentUser(): CurrentUser {
  const user = useContext(CurrentUserContext);
  if (!user) {
    throw new Error('useCurrentUser must be used inside WorkspaceShell');
  }
  return user;
}

export function WorkspaceShell({
  user,
  children,
}: {
  user: CurrentUser;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { appearance, resolvedTheme, toggleMode } = useTheme();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [expandedDomains, setExpandedDomains] = useState<Record<string, boolean>>({});
  const [loggingOut, setLoggingOut] = useState(false);

  const isAdmin = user.role === 'owner' || user.role === 'admin';
  const brandName = appearance.workspaceBrand?.appName || 'SpaceY Mail';

  // Group authorized mailboxes by domain for the signature Monochrome Noir tree
  const domainGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        domainId: string;
        domainName: string;
        badgeColor: string;
        unread: number;
        mailboxes: CurrentUser['authorizedMailboxes'];
      }
    >();
    for (const mbx of user.authorizedMailboxes) {
      const group = map.get(mbx.domainId) ?? {
        domainId: mbx.domainId,
        domainName: mbx.domainName,
        badgeColor: mbx.badgeColor,
        unread: 0,
        mailboxes: [],
      };
      group.mailboxes.push(mbx);
      group.unread += mbx.unreadCount;
      map.set(mbx.domainId, group);
    }
    return Array.from(map.values());
  }, [user.authorizedMailboxes]);

  const totalUnread = useMemo(
    () => user.authorizedMailboxes.reduce((sum, m) => sum + m.unreadCount, 0),
    [user.authorizedMailboxes],
  );

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await bffRequest('/api/auth/logout', { method: 'POST' });
    } finally {
      router.replace('/login');
      router.refresh();
    }
  };

  const railItems = [
    {
      href: '/mail',
      label: '统一收件箱（T7 预留）',
      icon: Inbox,
      active: pathname.startsWith('/mail'),
      show: true,
    },
    {
      href: '/admin/overview',
      label: '系统总览与队列健康',
      icon: Activity,
      active: pathname === '/admin/overview',
      show: isAdmin,
    },
    {
      href: '/admin/domains',
      label: '多域名与 DNS 绿灯巡检',
      icon: Globe,
      active: pathname.startsWith('/admin/domains'),
      show: isAdmin,
    },
    {
      href: '/admin/mailboxes',
      label: '邮箱账号与白名单联动',
      icon: Users,
      active: pathname.startsWith('/admin/mailboxes'),
      show: isAdmin,
    },
    {
      href: '/admin/audit',
      label: '安全审计日志',
      icon: ScrollText,
      active: pathname.startsWith('/admin/audit'),
      show: isAdmin,
    },
    {
      href: '/admin/marketing',
      label: '邮件营销（阶段三 Listmonk 预留）',
      icon: Megaphone,
      active: pathname.startsWith('/admin/marketing'),
      show: isAdmin,
    },
    {
      href: '/settings/appearance',
      label: '主题与品牌自定义',
      icon: Palette,
      active: pathname.startsWith('/settings/appearance'),
      show: true,
    },
    {
      href: '/settings/security',
      label: '安全与 TOTP MFA',
      icon: ShieldCheck,
      active: pathname.startsWith('/settings/security'),
      show: true,
    },
  ].filter((item) => item.show);

  const sidebarContent = (
    <div className="flex h-full flex-col gap-1.5 overflow-y-auto px-3 py-4">
      <div className="mb-2 flex items-center justify-between px-2">
        <Link href={isAdmin ? '/admin/overview' : '/mail'} className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <Sparkles className="h-3.5 w-3.5" strokeWidth={1.6} />
          </span>
          <span className="text-[15px] font-bold tracking-tight text-foreground">{brandName}</span>
        </Link>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          className="flex h-7 w-7 items-center justify-center rounded-pill text-muted-foreground hover:bg-muted lg:hidden"
          aria-label="关闭导航"
        >
          <X className="h-4 w-4" strokeWidth={1.5} />
        </button>
      </div>

      {/* Section: Mail Workspace (T7 Reserved Entry) */}
      <div className="px-3 pt-1 text-[11px] font-semibold text-muted-foreground">邮件工作台</div>
      <Link
        href="/mail"
        onClick={() => setMobileMenuOpen(false)}
        className={cn(
          'flex items-center justify-between rounded-pill px-3.5 py-2 text-[13px] font-medium transition-all',
          pathname.startsWith('/mail')
            ? 'bg-primary text-primary-foreground font-semibold shadow-sm'
            : 'text-foreground/80 hover:bg-muted/70 hover:text-foreground',
        )}
      >
        <span className="flex items-center gap-2.5">
          <Inbox className="h-4 w-4" strokeWidth={1.5} />
          <span>全部收件箱</span>
        </span>
        {totalUnread > 0 && (
          <span
            className={cn(
              'tabular-nums-strict flex h-5 min-w-[20px] items-center justify-center rounded-pill px-1.5 text-[11px] font-semibold',
              pathname.startsWith('/mail')
                ? 'bg-primary-foreground text-primary'
                : 'bg-primary text-primary-foreground',
            )}
          >
            {totalUnread}
          </span>
        )}
      </Link>

      {/* Domain -> Mailbox Tree with 1px Monochrome vertical guide */}
      {domainGroups.length > 0 && (
        <div className="mt-1 space-y-1">
          {domainGroups.map((group) => {
            const expanded = expandedDomains[group.domainId] ?? true;
            const dot = resolveDomainColor(group.badgeColor).dotHex;
            return (
              <div key={group.domainId}>
                <button
                  type="button"
                  onClick={() =>
                    setExpandedDomains((prev) => ({
                      ...prev,
                      [group.domainId]: !expanded,
                    }))
                  }
                  className="flex w-full items-center justify-between rounded-pill px-3 py-1.5 text-[12.5px] font-medium text-foreground/80 transition-colors hover:bg-muted/70"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {expanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                    )}
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: dot }} />
                    <span className="truncate">{group.domainName}</span>
                  </span>
                  <span className="tabular-nums-strict text-[11px] text-muted-foreground">
                    {group.mailboxes.length}
                  </span>
                </button>
                {expanded && (
                  <div className="ml-5 mt-0.5 flex flex-col gap-0.5 border-l border-tree-line pl-3">
                    {group.mailboxes.map((mbx) => (
                      <Link
                        key={mbx.id}
                        href={`/mail?scope=mailbox:${mbx.id}`}
                        onClick={() => setMobileMenuOpen(false)}
                        className="flex items-center justify-between rounded-pill px-2.5 py-1.5 text-[12px] text-foreground/75 transition-all hover:bg-background hover:text-foreground hover:shadow-card"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <Mail className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                          <span className="truncate">{mbx.localPart}@</span>
                        </span>
                        {mbx.unreadCount > 0 && (
                          <span className="tabular-nums-strict text-[11px] text-muted-foreground">
                            {mbx.unreadCount}
                          </span>
                        )}
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Section: Multi-Domain Admin Console */}
      {isAdmin && (
        <>
          <div className="mt-3 px-3 pt-1 text-[11px] font-semibold text-muted-foreground">
            多域名管理台
          </div>
          {[
            { href: '/admin/overview', label: '系统总览与队列', icon: Activity },
            { href: '/admin/domains', label: '域名与 DNS 巡检', icon: Globe },
            { href: '/admin/mailboxes', label: '邮箱账号与别名', icon: Users },
            { href: '/admin/audit', label: '安全审计日志', icon: ScrollText },
            { href: '/admin/marketing', label: '邮件营销 (Phase 3)', icon: Megaphone },
          ].map((item) => {
            const Icon = item.icon;
            const active =
              item.href === '/admin/overview'
                ? pathname === '/admin/overview'
                : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setMobileMenuOpen(false)}
                className={cn(
                  'flex items-center gap-2.5 rounded-pill px-3.5 py-2 text-[13px] font-medium transition-all',
                  active
                    ? 'bg-primary text-primary-foreground font-semibold shadow-sm'
                    : 'text-foreground/80 hover:bg-muted/70 hover:text-foreground',
                )}
              >
                <Icon className="h-4 w-4 shrink-0" strokeWidth={1.5} />
                <span className="truncate">{item.label}</span>
              </Link>
            );
          })}
        </>
      )}

      {/* Section: Personalization & Security */}
      <div className="mt-3 px-3 pt-1 text-[11px] font-semibold text-muted-foreground">
        偏好与安全
      </div>
      {[
        { href: '/settings/appearance', label: '主题与品牌自定义', icon: Palette },
        { href: '/settings/security', label: '安全与 TOTP MFA', icon: ShieldCheck },
      ].map((item) => {
        const Icon = item.icon;
        const active = pathname.startsWith(item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            onClick={() => setMobileMenuOpen(false)}
            className={cn(
              'flex items-center gap-2.5 rounded-pill px-3.5 py-2 text-[13px] font-medium transition-all',
              active
                ? 'bg-background text-foreground font-semibold shadow-card'
                : 'text-foreground/80 hover:bg-muted/70 hover:text-foreground',
            )}
          >
            <Icon className="h-4 w-4 shrink-0" strokeWidth={1.5} />
            <span className="truncate">{item.label}</span>
          </Link>
        );
      })}

      {/* User Profile & Logout Footer */}
      <div className="mt-auto border-t border-border/70 pt-3">
        <div className="flex items-center justify-between gap-2 rounded-card bg-background/80 px-3 py-2.5 shadow-card">
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold text-foreground">{user.displayName}</div>
            <div className="truncate text-[11px] text-muted-foreground">{user.email}</div>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            disabled={loggingOut}
            title="退出登录"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-pill text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <LogOut className="h-4 w-4" strokeWidth={1.5} />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <CurrentUserContext.Provider value={user}>
      <div className="flex min-h-screen flex-col gap-2.5 p-2.5 lg:h-screen lg:flex-row lg:overflow-hidden">
        {/* Mobile Top Bar */}
        <header className="frosted-panel flex items-center justify-between px-4 py-2.5 lg:hidden">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="flex h-8 w-8 items-center justify-center rounded-pill bg-background shadow-card"
              aria-label="打开菜单"
            >
              <Menu className="h-4 w-4" strokeWidth={1.5} />
            </button>
            <span className="text-sm font-bold tracking-tight">{brandName}</span>
          </div>
          <button
            type="button"
            onClick={toggleMode}
            className="flex h-8 w-8 items-center justify-center rounded-pill bg-background text-foreground shadow-card"
            title="切换浅色/深色主题"
          >
            {resolvedTheme === 'dark' ? (
              <Sun className="h-4 w-4" strokeWidth={1.5} />
            ) : (
              <Moon className="h-4 w-4" strokeWidth={1.5} />
            )}
          </button>
        </header>

        {/* Mobile Drawer */}
        {mobileMenuOpen && (
          <div
            className="fixed inset-0 z-50 flex bg-black/40 backdrop-blur-sm lg:hidden"
            onClick={(e) => {
              if (e.target === e.currentTarget) setMobileMenuOpen(false);
            }}
          >
            <aside className="frosted-panel m-2.5 w-72 overflow-hidden">{sidebarContent}</aside>
          </div>
        )}

        {/* Far-left Monochrome Pill Icon Rail (Desktop) */}
        <aside className="frosted-panel hidden w-[54px] shrink-0 flex-col items-center justify-between rounded-pill py-3.5 lg:flex">
          <div className="flex flex-col items-center gap-2">
            <Link
              href={isAdmin ? '/admin/overview' : '/mail'}
              title={brandName}
              className="mb-1 flex h-9 w-9 items-center justify-center text-foreground"
            >
              <Sparkles className="h-5 w-5" strokeWidth={1.6} />
            </Link>
            {railItems.map((item) => {
              const Icon = item.icon;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  title={item.label}
                  className={cn(
                    'flex h-9 w-9 items-center justify-center rounded-full transition-all',
                    item.active
                      ? 'bg-background text-foreground shadow-card'
                      : 'text-foreground/65 hover:bg-muted/70 hover:text-foreground',
                  )}
                >
                  <Icon className="h-[17px] w-[17px]" strokeWidth={1.5} />
                </Link>
              );
            })}
            <div className="my-1 h-10 w-px bg-tree-line" />
          </div>

          <div className="flex flex-col items-center gap-2">
            <button
              type="button"
              onClick={toggleMode}
              title="切换浅色 / 深色主题"
              className="flex h-9 w-9 items-center justify-center rounded-full text-foreground/70 transition-colors hover:bg-muted/70 hover:text-foreground"
            >
              {resolvedTheme === 'dark' ? (
                <Sun className="h-[17px] w-[17px]" strokeWidth={1.5} />
              ) : (
                <Moon className="h-[17px] w-[17px]" strokeWidth={1.5} />
              )}
            </button>
          </div>
        </aside>

        {/* Left Floating Tree Sidebar (Desktop) */}
        <aside className="frosted-panel hidden w-[228px] shrink-0 overflow-hidden lg:flex lg:flex-col">
          {sidebarContent}
        </aside>

        {/* Main Workspace Floating Panel */}
        <main className="frosted-panel flex min-h-0 flex-1 flex-col overflow-y-auto">
          {children}
        </main>
      </div>
    </CurrentUserContext.Provider>
  );
}
