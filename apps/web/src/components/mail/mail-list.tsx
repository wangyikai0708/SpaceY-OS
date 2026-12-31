'use client';

import React from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  Archive,
  Bell,
  CheckSquare,
  Inbox,
  MailOpen,
  Paperclip,
  RefreshCw,
  Search,
  Square,
  Star,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DomainBadge } from '@/components/ui/domain-badge';
import type { SseConnectionState } from '@/lib/api/use-mail-events';
import type { BatchMailAction, MailListItem, SystemFolder } from '@/lib/contracts';
import { formatRelativeMailTime } from '@/lib/mail/composer-helpers';
import { cn } from '@/lib/utils';

const FOLDER_LABELS: Record<SystemFolder, string> = {
  inbox: '收件箱',
  sent: '已发送',
  drafts: '草稿箱',
  archive: '归档',
  spam: '垃圾邮件',
  trash: '回收站',
};

export interface MailListProps {
  scopeLabel: string;
  isScopedView: boolean;
  folder: SystemFolder;
  items: MailListItem[];
  selectedId: string | null;
  checkedIds: Set<string>;
  searchValue: string;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  unreadOnly: boolean;
  starredOnly: boolean;
  hasAttachmentOnly: boolean;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  warning: string | null;
  hasAuthorizedMailboxes: boolean;
  isAdmin: boolean;
  sseStatus: SseConnectionState;
  pendingNewCount: number;
  providerMode: 'live' | 'mock';
  onSearchChange: (val: string) => void;
  onSearchSubmit: () => void;
  onSearchInAllDomains: () => void;
  onToggleUnreadOnly: () => void;
  onToggleStarredOnly: () => void;
  onToggleHasAttachment: () => void;
  onResetFilters: () => void;
  onSelectMessage: (item: MailListItem) => void;
  onToggleCheck: (id: string) => void;
  onToggleSelectAll: () => void;
  onBatchAction: (action: BatchMailAction, ids?: string[]) => void;
  onToggleStar: (item: MailListItem) => void;
  onRefresh: () => void;
  onLoadMore: () => void;
  onShowPendingNew: () => void;
  onReconnectSse: () => void;
  listScrollRef: React.RefObject<HTMLDivElement | null>;
}

export function MailList({
  scopeLabel,
  isScopedView,
  folder,
  items,
  selectedId,
  checkedIds,
  searchValue,
  searchInputRef,
  unreadOnly,
  starredOnly,
  hasAttachmentOnly,
  loading,
  loadingMore,
  hasMore,
  error,
  warning,
  hasAuthorizedMailboxes,
  isAdmin,
  sseStatus,
  pendingNewCount,
  providerMode,
  onSearchChange,
  onSearchSubmit,
  onSearchInAllDomains,
  onToggleUnreadOnly,
  onToggleStarredOnly,
  onToggleHasAttachment,
  onResetFilters,
  onSelectMessage,
  onToggleCheck,
  onToggleSelectAll,
  onBatchAction,
  onToggleStar,
  onRefresh,
  onLoadMore,
  onShowPendingNew,
  onReconnectSse,
  listScrollRef,
}: MailListProps) {
  const hasFilters = Boolean(searchValue.trim() || unreadOnly || starredOnly || hasAttachmentOnly);
  const allChecked = items.length > 0 && checkedIds.size === items.length;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header & Search */}
      <div className="space-y-2.5 border-b border-border px-3.5 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-sm font-bold tracking-tight text-foreground">
              {scopeLabel}
            </h1>
            <Badge variant="neutral" className="text-[10px]">
              {FOLDER_LABELS[folder]}
            </Badge>
            {providerMode === 'mock' && (
              <Badge variant="warning" className="text-[10px]">
                Mock 联调
              </Badge>
            )}
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={sseStatus === 'connected' ? onRefresh : onReconnectSse}
              title={
                sseStatus === 'connected'
                  ? 'SSE 实时推送已连接 · 点击刷新列表'
                  : sseStatus === 'polling'
                    ? '实时推送降级为 30s 轮询 · 点击重连'
                    : '正在连接实时推送...'
              }
              className={cn(
                'inline-flex h-7 items-center gap-1 rounded-pill px-2 text-[11px] font-medium transition-colors',
                sseStatus === 'connected'
                  ? 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  : 'bg-status-warning-bg text-status-warning-fg',
              )}
            >
              {sseStatus === 'connected' ? (
                <Wifi className="h-3.5 w-3.5 text-status-success-fg" strokeWidth={1.6} />
              ) : (
                <WifiOff className="h-3.5 w-3.5" strokeWidth={1.6} />
              )}
              <span className="hidden sm:inline">
                {sseStatus === 'connected'
                  ? '实时'
                  : sseStatus === 'polling'
                    ? '轮询降级'
                    : '重连中'}
              </span>
            </button>
            <button
              type="button"
              onClick={onRefresh}
              title="刷新邮件列表"
              aria-label="刷新邮件列表"
              className="flex h-7 w-7 items-center justify-center rounded-pill text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} strokeWidth={1.5} />
            </button>
          </div>
        </div>

        {/* Rounded Pill Global Search Bar */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSearchSubmit();
          }}
          className="relative"
        >
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            strokeWidth={1.6}
          />
          <input
            ref={searchInputRef}
            type="search"
            value={searchValue}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索全部域名邮件 (/) 支持 domain: from: is:unread"
            aria-label="搜索邮件"
            className="h-9 w-full rounded-pill border border-border bg-surface-subtle/80 pl-8 pr-8 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:bg-background focus:outline-none focus:ring-2 focus:ring-ring/10"
          />
          {searchValue && (
            <button
              type="button"
              onClick={() => onSearchChange('')}
              aria-label="清空搜索"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.6} />
            </button>
          )}
        </form>

        {/* Quick Filter Chips */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleUnreadOnly}
            className={cn(
              'rounded-pill border px-2.5 py-0.5 text-[11px] font-medium transition-all',
              unreadOnly
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-background text-foreground/75 hover:bg-surface-subtle',
            )}
          >
            未读
          </button>
          <button
            type="button"
            onClick={onToggleStarredOnly}
            className={cn(
              'rounded-pill border px-2.5 py-0.5 text-[11px] font-medium transition-all',
              starredOnly
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-background text-foreground/75 hover:bg-surface-subtle',
            )}
          >
            星标
          </button>
          <button
            type="button"
            onClick={onToggleHasAttachment}
            className={cn(
              'rounded-pill border px-2.5 py-0.5 text-[11px] font-medium transition-all',
              hasAttachmentOnly
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-background text-foreground/75 hover:bg-surface-subtle',
            )}
          >
            含附件
          </button>
          {isScopedView && searchValue.trim() && (
            <button
              type="button"
              onClick={onSearchInAllDomains}
              className="rounded-pill border border-border bg-surface-subtle px-2.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-background"
            >
              在全部域名中搜索
            </button>
          )}
          {hasFilters && (
            <button
              type="button"
              onClick={onResetFilters}
              className="ml-auto text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              清除筛选
            </button>
          )}
        </div>
      </div>

      {/* SSE New Mail Banner (when scrolled down) */}
      {pendingNewCount > 0 && (
        <button
          type="button"
          onClick={onShowPendingNew}
          className="mx-3 mt-2.5 flex items-center justify-center gap-1.5 rounded-pill bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground shadow-sm transition-opacity hover:opacity-90"
        >
          <Bell className="h-3.5 w-3.5" strokeWidth={1.6} />
          <span>{pendingNewCount} 封新邮件到达 · 点击查看</span>
        </button>
      )}

      {/* Degraded Upstream Warning */}
      {warning && (
        <div className="mx-3 mt-2 rounded-control border border-status-warning-fg/20 bg-status-warning-bg px-3 py-2 text-[11px] text-status-warning-fg">
          {warning}
        </div>
      )}

      {/* Multi-Select Batch Action Toolbar */}
      {checkedIds.size > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border bg-surface-subtle/90 px-3.5 py-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onToggleSelectAll}
              className="flex items-center gap-1.5 text-xs font-medium text-foreground"
            >
              {allChecked ? (
                <CheckSquare className="h-4 w-4 text-primary" strokeWidth={1.6} />
              ) : (
                <Square className="h-4 w-4 text-muted-foreground" strokeWidth={1.6} />
              )}
              <span>已选 {checkedIds.size} 封</span>
            </button>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-[11px]"
              onClick={() => onBatchAction('mark_read')}
              title="批量标为已读"
            >
              <MailOpen className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>已读</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-[11px]"
              onClick={() => onBatchAction('archive')}
              title="批量归档"
            >
              <Archive className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>归档</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-[11px] text-status-danger-fg"
              onClick={() => onBatchAction('trash')}
              title="批量移至回收站"
            >
              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>删除</span>
            </Button>
          </div>
        </div>
      )}

      {/* Mail Rows Scrollable Region */}
      <div ref={listScrollRef} className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
        {loading && items.length === 0 ? (
          <div className="space-y-2 p-1">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div
                key={idx}
                className="h-20 animate-pulse rounded-card border border-border/60 bg-surface-subtle/70"
              />
            ))}
          </div>
        ) : error ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertCircle className="h-8 w-8 text-status-danger-fg" strokeWidth={1.5} />
            <div className="text-xs font-semibold text-foreground">邮件列表加载失败</div>
            <p className="text-[11px] text-muted-foreground">{error}</p>
            <Button size="sm" variant="primary" onClick={onRefresh}>
              重试
            </Button>
          </div>
        ) : !hasAuthorizedMailboxes ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-surface-subtle text-muted-foreground">
              <Inbox className="h-5 w-5" strokeWidth={1.5} />
            </div>
            <div className="text-xs font-semibold text-foreground">暂未绑定授权邮箱</div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              请先在多域名管理台完成域名 DNS 巡检并创建邮箱账号，绑定后即可在此统一收发。
            </p>
            {isAdmin && (
              <Link href="/admin/mailboxes">
                <Button size="sm" variant="primary">
                  前往管理邮箱账号
                </Button>
              </Link>
            )}
          </div>
        ) : items.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-surface-subtle text-muted-foreground">
              <Inbox className="h-5 w-5" strokeWidth={1.5} />
            </div>
            <div className="text-xs font-semibold text-foreground">
              {hasFilters ? '未找到匹配的邮件' : 'Inbox Zero · 当前视图暂无邮件'}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {hasFilters ? '尝试放宽关键词或切换到全部域名视图。' : '所有邮件均已处理完毕，保持清爽。'}
            </p>
            {hasFilters && (
              <Button size="sm" variant="secondary" onClick={onResetFilters}>
                清空筛选条件
              </Button>
            )}
          </div>
        ) : (
          <>
            {items.map((item) => {
              const isSelected = item.id === selectedId;
              const isChecked = checkedIds.has(item.id);
              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectMessage(item)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectMessage(item);
                    }
                  }}
                  style={{
                    paddingTop: 'var(--mail-row-py)',
                    paddingBottom: 'var(--mail-row-py)',
                  }}
                  className={cn(
                    'group relative cursor-pointer rounded-card border px-3 transition-all',
                    isSelected
                      ? 'border-border-strong bg-background shadow-card'
                      : 'border-transparent bg-surface-subtle/50 hover:border-border/80 hover:bg-background/80',
                  )}
                >
                  <div className="flex items-start gap-2.5">
                    {/* Multi-select Checkbox & Unread Dot */}
                    <div className="flex flex-col items-center gap-1.5 pt-0.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleCheck(item.id);
                        }}
                        aria-label={`选择邮件 ${item.subject}`}
                        className="text-muted-foreground transition-colors hover:text-foreground"
                      >
                        {isChecked ? (
                          <CheckSquare className="h-4 w-4 text-primary" strokeWidth={1.6} />
                        ) : (
                          <Square className="h-4 w-4 opacity-50 group-hover:opacity-100" strokeWidth={1.5} />
                        )}
                      </button>
                      {item.isUnread && (
                        <span
                          className="h-2 w-2 rounded-full bg-primary"
                          title="未读邮件"
                        />
                      )}
                    </div>

                    {/* Content */}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={cn(
                              'truncate text-[13px] text-foreground',
                              item.isUnread ? 'font-bold' : 'font-medium',
                            )}
                          >
                            {item.from.name || item.from.address}
                          </span>
                          {item.messageCount > 1 && (
                            <span className="tabular-nums-strict rounded-pill bg-muted px-1.5 py-0 text-[10px] font-semibold text-muted-foreground">
                              {item.messageCount}
                            </span>
                          )}
                        </div>
                        <span className="tabular-nums-strict shrink-0 text-[11px] text-muted-foreground">
                          {formatRelativeMailTime(item.receivedAt)}
                        </span>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={cn(
                            'truncate text-xs',
                            item.isUnread ? 'font-semibold text-foreground' : 'text-foreground/85',
                          )}
                        >
                          {item.subject}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          {item.hasAttachment && (
                            <Paperclip
                              className="h-3 w-3 text-muted-foreground"
                              strokeWidth={1.5}
                            />
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleStar(item);
                            }}
                            aria-label={item.isStarred ? '取消星标' : '标记星标'}
                            className="p-0.5 text-muted-foreground hover:text-amber-500"
                          >
                            <Star
                              className={cn(
                                'h-3.5 w-3.5',
                                item.isStarred && 'fill-amber-500 text-amber-500',
                              )}
                              strokeWidth={1.5}
                            />
                          </button>
                        </div>
                      </div>

                      <p className="line-clamp-1 text-[11px] text-muted-foreground">
                        {item.preview || (item.hasAttachment ? '仅含附件（点击查看或下载）' : '（无正文摘要）')}
                      </p>

                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <DomainBadge
                          domainName={item.domainName}
                          badgeColor={item.domainBadgeColor}
                          title={`收件账号：${item.mailboxAddress}`}
                          className="px-2 py-0 text-[10px]"
                        />
                        <span className="truncate font-mono text-[10px] text-muted-foreground">
                          {item.mailboxAddress}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}

            {hasMore && (
              <div className="pt-2 text-center">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={onLoadMore}
                  disabled={loadingMore}
                  className="w-full"
                >
                  {loadingMore ? '加载中...' : '加载更多邮件'}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
