'use client';

import React, {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useMemo,
  useState,
} from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  Activity,
  Archive,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  Inbox,
  LogOut,
  Mail,
  MailWarning,
  Megaphone,
  Menu,
  Moon,
  Palette,
  PenSquare,
  ScrollText,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Star,
  Sun,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { useTheme } from '@/components/theme/theme-provider';
import { bffRequest } from '@/lib/api/client';
import type { CurrentUser, MailFolderCounts, SystemFolder } from '@/lib/contracts';
import { cn, resolveDomainColor } from '@/lib/utils';

const CurrentUserContext = createContext<CurrentUser | null>(null);

export interface MailShellSyncValue {
  folderCounts: MailFolderCounts | null;
  mailboxUnread: Record<string, number>;
  updateMailCounts: (counts: MailFolderCounts, mailboxUnread: Record<string, number>) => void;
  composeSignal: number;
  triggerCompose: () => void;
  focusSearchSignal: number;
  triggerFocusSearch: () => void;
}

const MailShellSyncContext = createContext<MailShellSyncValue>({
  folderCounts: null,
  mailboxUnread: {},
  updateMailCounts: () => {},
  composeSignal: 0,
  triggerCompose: () => {},
  focusSearchSignal: 0,
  triggerFocusSearch: () => {},
});

export function useCurrentUser(): CurrentUser {
  const user = useContext(CurrentUserContext);
  if (!user) {
    throw new Error('useCurrentUser must be used inside WorkspaceShell');
  }
  return user;
}

export function useMailShellSync(): MailShellSyncValue {
  return useContext(MailShellSyncContext);
}

function SidebarMailTree({
  user,
  pathname,
  onNavigateDone,
  onComposeClick,
}: {
  user: CurrentUser;
  pathname: string;
  onNavigateDone: () => void;
  onComposeClick: () => void;
}) {
  const searchParams = useSearchParams();
  const { folderCounts, mailboxUnread } = useMailShellSync();
  const [expandedDomains, setExpandedDomains] = useState<Record<string, boolean>>({});

  const isMailPage = pathname.startsWith('/mail');
  const currentScope = isMailPage ? searchParams.get('scope') || 'unified' : '';
  const currentFolder = (isMailPage ? searchParams.get('folder') || 'inbox' : '') as SystemFolder | '';
  const isUnreadFilter = isMailPage && searchParams.get('unread') === '1';
  const isStarredFilter = isMailPage && searchParams.get('starred') === '1';

  const domainGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        domainId: string;
        domainName: string;
        badgeColor: string;
        unread: number;
        mailboxes: Array<CurrentUser['authorizedMailboxes'][number] & { liveUnread: number }>;
      }
    >();
    for (const mbx of user.authorizedMailboxes) {
      const liveUnread = mailboxUnread[mbx.id] ?? mbx.unreadCount;
      const group = map.get(mbx.domainId) ?? {
        domainId: mbx.domainId,
        domainName: mbx.domainName,
        badgeColor: mbx.badgeColor,
        unread: 0,
        mailboxes: [],
      };
      group.mailboxes.push({ ...mbx, liveUnread });
      group.unread += liveUnread;
      map.set(mbx.domainId, group);
    }
    return Array.from(map.values());
  }, [user.authorizedMailboxes, mailboxUnread]);

  const totalUnread = useMemo(
    () =>
      user.authorizedMailboxes.reduce(
        (sum, m) => sum + (mailboxUnread[m.id] ?? m.unreadCount),
        0,
      ),
    [user.authorizedMailboxes, mailboxUnread],
  );

  const scopePrefix = currentScope && currentScope !== 'unified' ? `scope=${encodeURIComponent(currentScope)}&` : 'scope=unified&';

  const folderItems: Array<{
    key: string;
    label: string;
    href: string;
    icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
    count?: number;
    active: boolean;
  }> = [
    {
      key: 'unread',
      label: '未读',
      href: `/mail?${scopePrefix}folder=inbox&unread=1`,
      icon: Mail,
      count: folderCounts?.unread,
      active: isMailPage && currentFolder === 'inbox' && isUnreadFilter && !isStarredFilter,
    },
    {
      key: 'starred',
      label: '星标',
      href: `/mail?${scopePrefix}folder=inbox&starred=1`,
      icon: Star,
      count: folderCounts?.starred,
      active: isMailPage && isStarredFilter,
    },
    {
      key: 'sent',
      label: '已发送',
      href: `/mail?${scopePrefix}folder=sent`,
      icon: Send,
      count: folderCounts?.sent,
      active: isMailPage && currentFolder === 'sent',
    },
    {
      key: 'drafts',
      label: '草稿箱',
      href: `/mail?${scopePrefix}folder=drafts`,
      icon: FileText,
      count: folderCounts?.drafts,
      active: isMailPage && currentFolder === 'drafts',
    },
    {
      key: 'archive',
      label: '归档',
      href: `/mail?${scopePrefix}folder=archive`,
      icon: Archive,
      count: folderCounts?.archive,
      active: isMailPage && currentFolder === 'archive',
    },
    {
      key: 'spam',
      label: '垃圾邮件',
      href: `/mail?${scopePrefix}folder=spam`,
      icon: MailWarning,
      count: folderCounts?.spam,
      active: isMailPage && currentFolder === 'spam',
    },
    {
      key: 'trash',
      label: '回收站',
      href: `/mail?${scopePrefix}folder=trash`,
      icon: Trash2,
      count: folderCounts?.trash,
      active: isMailPage && currentFolder === 'trash',
    },
  ];

  const isUnifiedInboxActive =
    isMailPage &&
    currentScope === 'unified' &&
    currentFolder === 'inbox' &&
    !isUnreadFilter &&
    !isStarredFilter;

  return (
    <>
      <div className="mb-1.5 px-1">
        <button
          type="button"
          onClick={() => {
            onNavigateDone();
            onComposeClick();
          }}
          className="flex w-full items-center justify-center gap-2 rounded-pill bg-primary px-4 py-2 text-[13px] font-semibold text-primary-foreground shadow-sm transition-all hover:opacity-90 active:scale-[0.99]"
        >
          <PenSquare className="h-3.5 w-3.5" strokeWidth={1.7} />
          <span>写新邮件</span>
          <kbd className="ml-auto rounded-pill bg-primary-foreground/15 px-1.5 py-0.5 font-mono text-[10px]">
            c
          </kbd>
        </button>
      </div>

      <div className="px-3 pt-1 text-[11px] font-semibold text-muted-foreground">视图范围</div>
      <Link
        href="/mail?scope=unified&folder=inbox"
        onClick={onNavigateDone}
        className={cn(
          'flex items-center justify-between rounded-pill px-3.5 py-2 text-[13px] font-medium transition-all',
          isUnifiedInboxActive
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
              isUnifiedInboxActive
                ? 'bg-primary-foreground text-primary'
                : 'bg-primary text-primary-foreground',
            )}
          >
            {totalUnread}
          </span>
        )}
      </Link>

      {/* Standard System Folders */}
      <div className="mt-0.5 space-y-0.5">
        {folderItems.map((item) => {
          const Icon = item.icon;
          return (
            <Link
              key={item.key}
              href={item.href}
              onClick={onNavigateDone}
              className={cn(
                'flex items-center justify-between rounded-pill px-3.5 py-1.5 text-[12.5px] transition-all',
                item.active
                  ? 'bg-background font-semibold text-foreground shadow-card'
                  : 'text-foreground/75 hover:bg-muted/70 hover:text-foreground',
              )}
            >
              <span className="flex items-center gap-2.5">
                <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                <span>{item.label}</span>
              </span>
              {typeof item.count === 'number' && item.count > 0 && (
                <span className="tabular-nums-strict text-[11px] text-muted-foreground">
                  {item.count}
                </span>
              )}
            </Link>
          );
        })}
      </div>

      {/* Domain -> Mailbox Tree with 1px Monochrome vertical guide */}
      {domainGroups.length > 0 && (
        <div className="mt-2.5 space-y-1">
          <div className="px-3 text-[11px] font-semibold text-muted-foreground">
            按域名 / 账号切换
          </div>
          {domainGroups.map((group) => {
            const expanded = expandedDomains[group.domainId] ?? true;
            const dot = resolveDomainColor(group.badgeColor).dotHex;
            const domainActive = isMailPage && currentScope === `domain:${group.domainId}`;
            return (
              <div key={group.domainId}>
                <div
                  className={cn(
                    'flex items-center justify-between rounded-pill px-2 py-1 text-[12.5px] font-medium transition-colors',
                    domainActive
                      ? 'bg-background font-semibold text-foreground shadow-card'
                      : 'text-foreground/80 hover:bg-muted/70',
                  )}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedDomains((prev) => ({
                        ...prev,
                        [group.domainId]: !expanded,
                      }))
                    }
                    aria-label={expanded ? `折叠 ${group.domainName}` : `展开 ${group.domainName}`}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
                  >
                    {expanded ? (
                      <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.5} />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.5} />
                    )}
                  </button>
                  <Link
                    href={`/mail?scope=domain:${group.domainId}&folder=inbox`}
                    onClick={onNavigateDone}
                    className="flex min-w-0 flex-1 items-center gap-2 py-0.5"
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: dot }} />
                    <span className="truncate">{group.domainName}</span>
                  </Link>
                  {group.unread > 0 ? (
                    <span className="tabular-nums-strict mr-1.5 flex h-4 min-w-[18px] items-center justify-center rounded-pill bg-primary px-1 text-[10px] font-semibold text-primary-foreground">
                      {group.unread}
                    </span>
                  ) : (
                    <span className="tabular-nums-strict mr-1.5 text-[11px] text-muted-foreground">
                      {group.mailboxes.length}
                    </span>
                  )}
                </div>

                {expanded && (
                  <div className="ml-5 mt-0.5 flex flex-col gap-0.5 border-l border-tree-line pl-3">
                    {group.mailboxes.map((mbx) => {
                      const mbxActive = isMailPage && currentScope === `mailbox:${mbx.id}`;
                      return (
                        <Link
                          key={mbx.id}
                          href={`/mail?scope=mailbox:${mbx.id}&folder=inbox`}
                          onClick={onNavigateDone}
                          className={cn(
                            'flex items-center justify-between rounded-pill px-2.5 py-1.5 text-[12px] transition-all',
                            mbxActive
                              ? 'bg-background font-semibold text-foreground shadow-card'
                              : 'text-foreground/75 hover:bg-background hover:text-foreground hover:shadow-card',
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <Mail className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                            <span className="truncate">{mbx.localPart}@</span>
                          </span>
                          {mbx.liveUnread > 0 && (
                            <span className="tabular-nums-strict text-[11px] font-semibold text-foreground">
                              {mbx.liveUnread}
                            </span>
                          )}
                        </Link>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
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
  const [loggingOut, setLoggingOut] = useState(false);

  const [folderCounts, setFolderCounts] = useState<MailFolderCounts | null>(null);
  const [mailboxUnread, setMailboxUnread] = useState<Record<string, number>>({});
  const [composeSignal, setComposeSignal] = useState(0);
  const [focusSearchSignal, setFocusSearchSignal] = useState(0);

  const isAdmin = user.role === 'owner' || user.role === 'admin';
  const brandName = appearance.workspaceBrand?.appName || 'SpaceY Mail';

  const updateMailCounts = useCallback(
    (counts: MailFolderCounts, nextMailboxUnread: Record<string, number>) => {
      setFolderCounts(counts);
      setMailboxUnread(nextMailboxUnread);
    },
    [],
  );

  const triggerCompose = useCallback(() => {
    if (!pathname.startsWith('/mail')) {
      router.push('/mail?compose=1');
      return;
    }
    setComposeSignal((n) => n + 1);
  }, [pathname, router]);

  const triggerFocusSearch = useCallback(() => {
    if (!pathname.startsWith('/mail')) {
      router.push('/mail');
      return;
    }
    setFocusSearchSignal((n) => n + 1);
  }, [pathname, router]);

  const syncValue = useMemo<MailShellSyncValue>(
    () => ({
      folderCounts,
      mailboxUnread,
      updateMailCounts,
      composeSignal,
      triggerCompose,
      focusSearchSignal,
      triggerFocusSearch,
    }),
    [
      folderCounts,
      mailboxUnread,
      updateMailCounts,
      composeSignal,
      triggerCompose,
      focusSearchSignal,
      triggerFocusSearch,
    ],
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
      label: '统一收件箱',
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
        <Link href="/mail" className="flex items-center gap-2">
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

      {/* Mail Navigation Tree */}
      <Suspense fallback={null}>
        <SidebarMailTree
          user={user}
          pathname={pathname}
          onNavigateDone={() => setMobileMenuOpen(false)}
          onComposeClick={triggerCompose}
        />
      </Suspense>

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
      <MailShellSyncContext.Provider value={syncValue}>
        <div className="flex min-h-screen flex-col gap-2.5 p-2.5 pb-16 md:pb-2.5 lg:h-screen lg:flex-row lg:overflow-hidden">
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
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={triggerCompose}
                className="flex h-8 items-center gap-1 rounded-pill bg-primary px-3 text-xs font-semibold text-primary-foreground shadow-sm"
              >
                <PenSquare className="h-3.5 w-3.5" strokeWidth={1.6} />
                <span>写信</span>
              </button>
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
            </div>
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
                href="/mail"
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
          <main className="frosted-panel flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
          </main>

          {/* Mobile Bottom Tab Bar (< 768px) */}
          <nav
            aria-label="移动端快捷导航"
            className="fixed inset-x-2.5 bottom-2 z-30 flex items-center justify-around rounded-pill border border-border bg-surface-elevated/95 px-2 py-1.5 shadow-modal backdrop-blur md:hidden"
          >
            <Link
              href="/mail?scope=unified&folder=inbox"
              className={cn(
                'flex flex-col items-center gap-0.5 rounded-pill px-3 py-1 text-[10px] font-medium',
                pathname.startsWith('/mail') ? 'text-foreground font-semibold' : 'text-muted-foreground',
              )}
            >
              <Inbox className="h-4 w-4" strokeWidth={1.6} />
              <span>收件箱</span>
            </Link>
            <button
              type="button"
              onClick={triggerFocusSearch}
              className="flex flex-col items-center gap-0.5 rounded-pill px-3 py-1 text-[10px] font-medium text-muted-foreground"
            >
              <Search className="h-4 w-4" strokeWidth={1.6} />
              <span>搜索</span>
            </button>
            <button
              type="button"
              onClick={triggerCompose}
              className="flex flex-col items-center gap-0.5 rounded-pill bg-primary px-4 py-1 text-[10px] font-semibold text-primary-foreground"
            >
              <PenSquare className="h-4 w-4" strokeWidth={1.6} />
              <span>写信</span>
            </button>
            <Link
              href={isAdmin ? '/admin/domains' : '/settings/appearance'}
              className={cn(
                'flex flex-col items-center gap-0.5 rounded-pill px-3 py-1 text-[10px] font-medium',
                pathname.startsWith('/admin') || pathname.startsWith('/settings')
                  ? 'text-foreground font-semibold'
                  : 'text-muted-foreground',
              )}
            >
              {isAdmin ? (
                <Globe className="h-4 w-4" strokeWidth={1.6} />
              ) : (
                <Palette className="h-4 w-4" strokeWidth={1.6} />
              )}
              <span>{isAdmin ? '管理' : '外观'}</span>
            </Link>
          </nav>
        </div>
      </MailShellSyncContext.Provider>
    </CurrentUserContext.Provider>
  );
}
