'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { RotateCcw } from 'lucide-react';
import { useCurrentUser, useMailShellSync } from '@/components/layout/workspace-shell';
import { useTheme } from '@/components/theme/theme-provider';
import { bffRequest, BffClientError } from '@/lib/api/client';
import { useMailEvents } from '@/lib/api/use-mail-events';
import type {
  BatchMailAction,
  MailDetail,
  MailListItem,
  MailMessagesResponseData,
  SystemFolder,
} from '@/lib/contracts';
import {
  buildReplyDraftContent,
  buildSenderIdentityOptions,
  resolveReplyIdentity,
} from '@/lib/mail/composer-helpers';
import { createMailShortcutDispatcher } from '@/lib/shortcuts/mail-shortcuts';
import { CommandPaletteModal, ShortcutsHelpModal } from './command-and-shortcuts-modals';
import { MailList } from './mail-list';
import { MailReader } from './mail-reader';
import { TiptapComposer, type ComposerInitialDraft } from './tiptap-composer';

const VALID_FOLDERS = new Set<SystemFolder>([
  'inbox',
  'sent',
  'drafts',
  'archive',
  'spam',
  'trash',
]);

interface ToastNotice {
  id: number;
  text: string;
  tone: 'neutral' | 'error';
  undoAction?: {
    ids: string[];
    action: BatchMailAction;
    targetFolder?: SystemFolder;
  };
}

export function MailWorkspace() {
  const user = useCurrentUser();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { appearance, resolvedTheme, toggleMode } = useTheme();
  const { updateMailCounts, composeSignal, focusSearchSignal } = useMailShellSync();

  const isAdmin = user.role === 'owner' || user.role === 'admin';
  const isMinimalList = appearance.layout === 'minimal_list';

  // URL-backed view state
  const scopeParam = searchParams.get('scope') || 'unified';
  const rawFolder = searchParams.get('folder') || 'inbox';
  const folder: SystemFolder = VALID_FOLDERS.has(rawFolder as SystemFolder)
    ? (rawFolder as SystemFolder)
    : 'inbox';
  const queryParam = searchParams.get('q') || '';
  const unreadOnly = searchParams.get('unread') === '1';
  const starredOnly = searchParams.get('starred') === '1';
  const hasAttachmentOnly = searchParams.get('hasAttachment') === '1';
  const selectedMsgId = searchParams.get('msg') || null;
  const composeParam = searchParams.get('compose') === '1';

  const [searchInput, setSearchInput] = useState(queryParam);
  const [items, setItems] = useState<MailListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [listWarning, setListWarning] = useState<string | null>(null);
  const [providerMode, setProviderMode] = useState<'live' | 'mock'>('live');

  const [detail, setDetail] = useState<MailDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [remoteImagesLoadedOnce, setRemoteImagesLoadedOnce] = useState(false);
  const [trustingSender, setTrustingSender] = useState(false);

  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [pendingNewItems, setPendingNewItems] = useState<MailListItem[]>([]);
  const [toast, setToast] = useState<ToastNotice | null>(null);

  const [composerOpen, setComposerOpen] = useState(false);
  const [composerDraft, setComposerDraft] = useState<ComposerInitialDraft | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const prevComposeSignalRef = useRef(composeSignal);
  const prevFocusSignalRef = useRef(focusSearchSignal);

  useEffect(() => {
    setSearchInput(queryParam);
  }, [queryParam]);

  const showToast = useCallback(
    (
      text: string,
      options?: {
        tone?: 'neutral' | 'error';
        undoAction?: ToastNotice['undoAction'];
      },
    ) => {
      const id = Date.now();
      setToast({ id, text, tone: options?.tone ?? 'neutral', undoAction: options?.undoAction });
      setTimeout(() => {
        setToast((cur) => (cur?.id === id ? null : cur));
      }, 5_000);
    },
    [],
  );

  const updateUrlParams = useCallback(
    (patch: Record<string, string | null | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === undefined || v === '') next.delete(k);
        else next.set(k, v);
      }
      const qs = next.toString();
      router.replace(qs ? `/mail?${qs}` : '/mail', { scroll: false });
    },
    [router, searchParams],
  );

  // Derive human-friendly scope title
  const scopeLabel = useMemo(() => {
    if (scopeParam === 'unified') return '全部收件箱 · Unified';
    if (scopeParam.startsWith('domain:')) {
      const domId = scopeParam.slice('domain:'.length);
      const found = user.authorizedMailboxes.find((m) => m.domainId === domId);
      return found ? `${found.domainName}` : '按域名视图';
    }
    if (scopeParam.startsWith('mailbox:')) {
      const mbxId = scopeParam.slice('mailbox:'.length);
      const found = user.authorizedMailboxes.find((m) => m.id === mbxId);
      return found ? found.address : '单账号视图';
    }
    return '全部收件箱';
  }, [scopeParam, user.authorizedMailboxes]);

  // Fetch mail list
  const fetchMessages = useCallback(
    async (opts?: { cursor?: string | null; append?: boolean }) => {
      if (opts?.append) setLoadingMore(true);
      else setListLoading(true);
      setListError(null);

      try {
        const sp = new URLSearchParams();
        sp.set('scope', scopeParam);
        sp.set('folder', folder);
        if (queryParam.trim()) sp.set('q', queryParam.trim());
        if (unreadOnly) sp.set('unread', '1');
        if (starredOnly) sp.set('starred', '1');
        if (hasAttachmentOnly) sp.set('hasAttachment', '1');
        if (opts?.cursor) sp.set('cursor', opts.cursor);
        sp.set('limit', '30');

        const res = await bffRequest<MailMessagesResponseData>(`/api/mail/messages?${sp.toString()}`);
        setProviderMode(res.data.mode);
        updateMailCounts(res.data.counts, res.data.mailboxUnread);
        setListWarning(res.meta?.warning ?? null);
        setNextCursor(res.meta?.nextCursor ?? null);
        setHasMore(Boolean(res.meta?.hasMore));

        if (opts?.append) {
          setItems((prev) => {
            const seen = new Set(prev.map((i) => i.id));
            return [...prev, ...res.data.items.filter((i) => !seen.has(i.id))];
          });
        } else {
          setItems(res.data.items);
          setCheckedIds(new Set());
          setPendingNewItems([]);
        }
      } catch (err) {
        setListError(err instanceof BffClientError ? err.message : '加载邮件列表失败');
      } finally {
        setListLoading(false);
        setLoadingMore(false);
      }
    },
    [scopeParam, folder, queryParam, unreadOnly, starredOnly, hasAttachmentOnly, updateMailCounts],
  );

  useEffect(() => {
    void fetchMessages();
  }, [fetchMessages]);

  // Fetch selected message detail
  const fetchDetail = useCallback(
    async (id: string, loadRemoteImages = false) => {
      setDetailLoading(true);
      setDetailError(null);
      try {
        const qs = loadRemoteImages ? '?loadRemoteImages=1' : '';
        const res = await bffRequest<MailDetail>(
          `/api/mail/messages/${encodeURIComponent(id)}${qs}`,
        );
        setDetail(res.data);
        setRemoteImagesLoadedOnce(loadRemoteImages);

        // Automatically mark unread message as read upon opening
        if (res.data.isUnread) {
          setItems((prev) => prev.map((it) => (it.id === id ? { ...it, isUnread: false } : it)));
          setDetail((cur) => (cur && cur.id === id ? { ...cur, isUnread: false } : cur));
          void bffRequest('/api/mail/messages/batch', {
            method: 'PATCH',
            body: JSON.stringify({ ids: [id], action: 'mark_read' }),
          }).catch(() => {});
        }
      } catch (err) {
        setDetailError(err instanceof BffClientError ? err.message : '加载邮件正文失败');
      } finally {
        setDetailLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!selectedMsgId) {
      setDetail(null);
      setDetailError(null);
      setRemoteImagesLoadedOnce(false);
      return;
    }
    void fetchDetail(selectedMsgId, false);
  }, [selectedMsgId, fetchDetail]);

  // Open new compose helper
  const openNewComposer = useCallback(() => {
    const identities = buildSenderIdentityOptions(user.authorizedMailboxes);
    let preferredKey = identities.find((i) => i.canSend && i.sendingEnabled)?.key;
    if (scopeParam.startsWith('mailbox:')) {
      const mbxId = scopeParam.slice('mailbox:'.length);
      const match = identities.find((i) => i.mailboxId === mbxId && !i.isAlias);
      if (match) preferredKey = match.key;
    } else if (scopeParam.startsWith('domain:')) {
      const domId = scopeParam.slice('domain:'.length);
      const match = identities.find((i) => i.domainId === domId && !i.isAlias);
      if (match) preferredKey = match.key;
    }

    setComposerDraft({
      mode: 'new',
      fromIdentityKey: preferredKey,
      to: [],
      cc: [],
      bcc: [],
      subject: '',
      initialBodyHtml: '<p></p>',
    });
    setComposerOpen(true);
  }, [user.authorizedMailboxes, scopeParam]);

  // Open Reply / Reply All / Forward with automatic From identity matching
  const openReplyComposer = useCallback(
    (mode: 'reply' | 'reply_all' | 'forward') => {
      if (!detail) return;
      const matched = resolveReplyIdentity(user.authorizedMailboxes, detail);
      const ownedAddresses = buildSenderIdentityOptions(user.authorizedMailboxes).map(
        (o) => o.address,
      );
      const replyData = buildReplyDraftContent(mode, detail, ownedAddresses);

      setComposerDraft({
        mode,
        fromIdentityKey: matched?.key,
        originalReplyDomain: mode === 'forward' ? undefined : matched?.domainName,
        to: replyData.to,
        cc: replyData.cc,
        bcc: [],
        subject: replyData.subject,
        initialBodyHtml: replyData.quotedHtml,
        inReplyToMessageId: replyData.inReplyToMessageId,
      });
      setComposerOpen(true);
    },
    [detail, user.authorizedMailboxes],
  );

  // Sync sidebar compose / search signals & ?compose=1 URL parameter
  useEffect(() => {
    if (composeSignal !== prevComposeSignalRef.current) {
      prevComposeSignalRef.current = composeSignal;
      openNewComposer();
    }
  }, [composeSignal, openNewComposer]);

  useEffect(() => {
    if (focusSearchSignal !== prevFocusSignalRef.current) {
      prevFocusSignalRef.current = focusSearchSignal;
      searchInputRef.current?.focus();
    }
  }, [focusSearchSignal]);

  useEffect(() => {
    if (composeParam) {
      openNewComposer();
      updateUrlParams({ compose: null });
    }
  }, [composeParam, openNewComposer, updateUrlParams]);

  // SSE Real-time Event Subscription
  const { status: sseStatus, reconnect: reconnectSse } = useMailEvents({
    enabled: user.authorizedMailboxes.length > 0,
    onEmailCreated: ({ message }) => {
      const matchesScope =
        scopeParam === 'unified' ||
        scopeParam === `domain:${message.domainId}` ||
        scopeParam === `mailbox:${message.mailboxId}`;
      const matchesFolder = (message.folder ?? 'inbox') === folder;

      if (matchesScope && matchesFolder) {
        const scrollTop = listScrollRef.current?.scrollTop ?? 0;
        if (scrollTop < 40) {
          setItems((prev) => {
            if (prev.some((i) => i.id === message.id)) return prev;
            return [message, ...prev];
          });
        } else {
          setPendingNewItems((prev) =>
            prev.some((i) => i.id === message.id) ? prev : [message, ...prev],
          );
        }
      }
      // Refresh unread badges cleanly
      void fetchMessages();
    },
    onEmailUpdated: ({ id, isUnread, isStarred, folder: nextFolder, deleted }) => {
      setItems((prev) => {
        if (deleted || (nextFolder && nextFolder !== folder && !starredOnly)) {
          return prev.filter((item) => item.id !== id);
        }
        return prev.map((item) =>
          item.id === id
            ? {
                ...item,
                ...(isUnread !== undefined ? { isUnread } : {}),
                ...(isStarred !== undefined ? { isStarred } : {}),
                ...(nextFolder ? { folder: nextFolder } : {}),
              }
            : item,
        );
      });
    },
    onPollingTick: () => {
      void fetchMessages();
    },
  });

  // Optimistic batch / single actions with rollback & Undo toast
  const executeBatchAction = useCallback(
    async (action: BatchMailAction, explicitIds?: string[], targetFolder?: SystemFolder) => {
      const ids = explicitIds ?? Array.from(checkedIds);
      if (ids.length === 0) return;

      const idSet = new Set(ids);
      const previousItems = items;
      const previousDetail = detail;

      // Optimistic UI update
      const removesFromList =
        action === 'archive' ||
        action === 'trash' ||
        action === 'spam' ||
        action === 'delete_forever' ||
        (action === 'move' && targetFolder && targetFolder !== folder);

      setItems((prev) => {
        if (removesFromList) {
          return prev.filter((it) => !idSet.has(it.id));
        }
        return prev.map((it) => {
          if (!idSet.has(it.id)) return it;
          if (action === 'mark_read') return { ...it, isUnread: false };
          if (action === 'mark_unread') return { ...it, isUnread: true };
          if (action === 'star') return { ...it, isStarred: true };
          if (action === 'unstar') return { ...it, isStarred: false };
          return it;
        });
      });

      if (detail && idSet.has(detail.id)) {
        if (removesFromList) {
          updateUrlParams({ msg: null });
          setDetail(null);
        } else {
          setDetail((cur) => {
            if (!cur) return cur;
            if (action === 'mark_read') return { ...cur, isUnread: false };
            if (action === 'mark_unread') return { ...cur, isUnread: true };
            if (action === 'star') return { ...cur, isStarred: true };
            if (action === 'unstar') return { ...cur, isStarred: false };
            return cur;
          });
        }
      }

      setCheckedIds(new Set());

      try {
        await bffRequest('/api/mail/messages/batch', {
          method: 'PATCH',
          body: JSON.stringify({
            ids,
            action,
            ...(targetFolder ? { targetFolder } : {}),
          }),
        });

        const undoMap: Partial<
          Record<BatchMailAction, { action: BatchMailAction; targetFolder?: SystemFolder }>
        > = {
          archive: { action: 'move', targetFolder: folder },
          trash: { action: 'move', targetFolder: folder },
          spam: { action: 'move', targetFolder: folder },
          mark_read: { action: 'mark_unread' },
          mark_unread: { action: 'mark_read' },
        };

        const actionText: Record<BatchMailAction, string> = {
          mark_read: '已标为已读',
          mark_unread: '已标为未读',
          star: '已添加星标',
          unstar: '已取消星标',
          archive: '已归档',
          trash: '已移至回收站',
          spam: '已移至垃圾邮件',
          move: '已移动邮件',
          delete_forever: '已永久删除',
        };

        const undo = undoMap[action];
        showToast(`${actionText[action]}（${ids.length} 封）`, {
          undoAction: undo ? { ids, ...undo } : undefined,
        });
        void fetchMessages();
      } catch (err) {
        // Automatic rollback on BFF failure
        setItems(previousItems);
        setDetail(previousDetail);
        showToast(err instanceof BffClientError ? err.message : '操作失败，已自动回滚', {
          tone: 'error',
        });
      }
    },
    [checkedIds, items, detail, folder, updateUrlParams, showToast, fetchMessages],
  );

  const handleSelectMessage = useCallback(
    (item: MailListItem) => {
      const isNarrow = typeof window !== 'undefined' && window.innerWidth < 768;
      if (isMinimalList || isNarrow) {
        const backQs = searchParams.toString();
        router.push(
          `/mail/thread/${encodeURIComponent(item.id)}${backQs ? `?from=${encodeURIComponent(backQs)}` : ''}`,
        );
        return;
      }
      updateUrlParams({ msg: item.id });
    },
    [isMinimalList, router, searchParams, updateUrlParams],
  );

  // Global keyboard shortcuts (automatically ignored while typing in inputs/Tiptap)
  useEffect(() => {
    const dispatcher = createMailShortcutDispatcher({
      onOpenCommandPalette: () => setCommandOpen((v) => !v),
      onToggleHelp: () => setShortcutsOpen((v) => !v),
      onCompose: openNewComposer,
      onFocusSearch: () => searchInputRef.current?.focus(),
      onGoUnified: () => router.push('/mail?scope=unified&folder=inbox'),
      onGoAdminDomains: isAdmin ? () => router.push('/admin/domains') : undefined,
      onNextMail: () => {
        if (items.length === 0) return;
        const idx = items.findIndex((i) => i.id === selectedMsgId);
        const next = items[Math.min(items.length - 1, idx + 1)];
        if (next) updateUrlParams({ msg: next.id });
      },
      onPrevMail: () => {
        if (items.length === 0) return;
        const idx = items.findIndex((i) => i.id === selectedMsgId);
        const prev = items[Math.max(0, idx <= 0 ? 0 : idx - 1)];
        if (prev) updateUrlParams({ msg: prev.id });
      },
      onOpenMail: () => {
        if (!selectedMsgId && items[0]) {
          handleSelectMessage(items[0]);
        }
      },
      onReply: () => {
        if (detail) openReplyComposer('reply');
      },
      onReplyAll: () => {
        if (detail) openReplyComposer('reply_all');
      },
      onForward: () => {
        if (detail) openReplyComposer('forward');
      },
      onArchive: () => {
        if (selectedMsgId) void executeBatchAction('archive', [selectedMsgId]);
      },
      onTrash: () => {
        if (selectedMsgId) void executeBatchAction('trash', [selectedMsgId]);
      },
      onToggleUnread: () => {
        if (detail) {
          void executeBatchAction(detail.isUnread ? 'mark_read' : 'mark_unread', [detail.id]);
        }
      },
      onToggleStar: () => {
        if (detail) {
          void executeBatchAction(detail.isStarred ? 'unstar' : 'star', [detail.id]);
        }
      },
    });

    const listener = (e: KeyboardEvent) => {
      dispatcher.handleKeyDown(e);
    };
    window.addEventListener('keydown', listener);
    return () => {
      window.removeEventListener('keydown', listener);
      dispatcher.reset();
    };
  }, [
    items,
    selectedMsgId,
    detail,
    isAdmin,
    router,
    openNewComposer,
    openReplyComposer,
    executeBatchAction,
    updateUrlParams,
    handleSelectMessage,
  ]);

  const handleTrustSender = async () => {
    if (!detail) return;
    setTrustingSender(true);
    try {
      await bffRequest('/api/mail/trusted-senders', {
        method: 'POST',
        body: JSON.stringify({ senderAddress: detail.from.address }),
      });
      showToast(`已将 ${detail.from.address} 加入外链图片信任列表`);
      await fetchDetail(detail.id, true);
    } catch (err) {
      showToast(err instanceof BffClientError ? err.message : '信任发件人失败', { tone: 'error' });
    } finally {
      setTrustingSender(false);
    }
  };

  return (
    <div className="relative flex h-full min-h-0 flex-1 overflow-hidden">
      {/* Middle Pane: Unified / Scoped Mail List */}
      <section
        className={
          isMinimalList
            ? 'flex h-full w-full flex-col overflow-hidden'
            : 'flex h-full w-full shrink-0 flex-col overflow-hidden border-r border-border md:w-[360px] xl:w-[390px]'
        }
      >
        <MailList
          scopeLabel={scopeLabel}
          isScopedView={scopeParam !== 'unified'}
          folder={folder}
          items={items}
          selectedId={selectedMsgId}
          checkedIds={checkedIds}
          searchValue={searchInput}
          searchInputRef={searchInputRef}
          unreadOnly={unreadOnly}
          starredOnly={starredOnly}
          hasAttachmentOnly={hasAttachmentOnly}
          loading={listLoading}
          loadingMore={loadingMore}
          hasMore={hasMore}
          error={listError}
          warning={listWarning}
          hasAuthorizedMailboxes={user.authorizedMailboxes.length > 0}
          isAdmin={isAdmin}
          sseStatus={sseStatus}
          pendingNewCount={pendingNewItems.length}
          providerMode={providerMode}
          onSearchChange={(val) => {
            setSearchInput(val);
            if (!val.trim() && queryParam) {
              updateUrlParams({ q: null });
            }
          }}
          onSearchSubmit={() => updateUrlParams({ q: searchInput.trim() || null })}
          onSearchInAllDomains={() =>
            updateUrlParams({ scope: 'unified', q: searchInput.trim() || null })
          }
          onToggleUnreadOnly={() => updateUrlParams({ unread: unreadOnly ? null : '1' })}
          onToggleStarredOnly={() => updateUrlParams({ starred: starredOnly ? null : '1' })}
          onToggleHasAttachment={() =>
            updateUrlParams({ hasAttachment: hasAttachmentOnly ? null : '1' })
          }
          onResetFilters={() => {
            setSearchInput('');
            updateUrlParams({ q: null, unread: null, starred: null, hasAttachment: null });
          }}
          onSelectMessage={handleSelectMessage}
          onToggleCheck={(id) =>
            setCheckedIds((prev) => {
              const next = new Set(prev);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            })
          }
          onToggleSelectAll={() => {
            if (checkedIds.size === items.length) setCheckedIds(new Set());
            else setCheckedIds(new Set(items.map((i) => i.id)));
          }}
          onBatchAction={(action, ids) => void executeBatchAction(action, ids)}
          onToggleStar={(item) =>
            void executeBatchAction(item.isStarred ? 'unstar' : 'star', [item.id])
          }
          onRefresh={() => void fetchMessages()}
          onLoadMore={() => {
            if (nextCursor) void fetchMessages({ cursor: nextCursor, append: true });
          }}
          onShowPendingNew={() => {
            setItems((prev) => {
              const seen = new Set(prev.map((i) => i.id));
              const additions = pendingNewItems.filter((i) => !seen.has(i.id));
              return [...additions, ...prev];
            });
            setPendingNewItems([]);
            listScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          onReconnectSse={reconnectSse}
          listScrollRef={listScrollRef}
        />
      </section>

      {/* Right Pane: Safe Mail Reader (Desktop Three-Pane Mode) */}
      {!isMinimalList && (
        <section className="hidden min-w-0 flex-1 flex-col overflow-hidden md:flex">
          <MailReader
            detail={detail}
            loading={detailLoading}
            error={detailError}
            remoteImagesLoadedOnce={remoteImagesLoadedOnce}
            trustingSender={trustingSender}
            onRetry={() => {
              if (selectedMsgId) void fetchDetail(selectedMsgId, remoteImagesLoadedOnce);
            }}
            onSelectThreadMessage={(id) => updateUrlParams({ msg: id })}
            onAction={(action) => {
              if (detail) void executeBatchAction(action, [detail.id]);
            }}
            onReply={openReplyComposer}
            onLoadRemoteImagesOnce={() => {
              if (detail) void fetchDetail(detail.id, true);
            }}
            onTrustSender={() => void handleTrustSender()}
          />
        </section>
      )}

      {/* Floating Tiptap Rich-Text Composer */}
      <TiptapComposer
        open={composerOpen}
        mailboxes={user.authorizedMailboxes}
        initialDraft={composerDraft}
        onClose={() => setComposerOpen(false)}
        onSent={({ fromAddress, to }) => {
          showToast(`邮件已通过 ${fromAddress} 发送至 ${to.join(', ')}`);
          void fetchMessages();
        }}
      />

      {/* Global Command Palette & Keyboard Shortcuts Help */}
      <CommandPaletteModal
        open={commandOpen}
        onClose={() => setCommandOpen(false)}
        user={user}
        resolvedTheme={resolvedTheme}
        onToggleTheme={toggleMode}
        onCompose={openNewComposer}
        onNavigate={(href) => router.push(href)}
        onOpenShortcuts={() => setShortcutsOpen(true)}
      />
      <ShortcutsHelpModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      {/* Monochrome Pill Toast with Undo */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-16 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-pill px-4 py-2 text-xs font-medium shadow-modal md:bottom-5 ${
            toast.tone === 'error'
              ? 'border border-status-danger-fg/30 bg-status-danger-bg text-status-danger-fg'
              : 'bg-primary text-primary-foreground'
          }`}
        >
          <span>{toast.text}</span>
          {toast.undoAction && (
            <button
              type="button"
              onClick={() => {
                const u = toast.undoAction!;
                setToast(null);
                void executeBatchAction(u.action, u.ids, u.targetFolder);
              }}
              className="inline-flex items-center gap-1 rounded-pill bg-primary-foreground/15 px-2 py-0.5 text-[11px] font-semibold hover:bg-primary-foreground/25"
            >
              <RotateCcw className="h-3 w-3" />
              <span>撤销</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
