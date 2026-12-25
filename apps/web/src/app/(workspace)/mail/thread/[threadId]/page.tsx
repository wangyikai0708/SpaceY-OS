'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useCurrentUser } from '@/components/layout/workspace-shell';
import { MailReader } from '@/components/mail/mail-reader';
import { TiptapComposer, type ComposerInitialDraft } from '@/components/mail/tiptap-composer';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { BatchMailAction, MailDetail } from '@/lib/contracts';
import {
  buildReplyDraftContent,
  buildSenderIdentityOptions,
  resolveReplyIdentity,
} from '@/lib/mail/composer-helpers';

function ThreadDetailContent() {
  const user = useCurrentUser();
  const router = useRouter();
  const params = useParams<{ threadId: string }>();
  const searchParams = useSearchParams();
  const fromQuery = searchParams.get('from');
  const messageId = decodeURIComponent(params.threadId ?? '');

  const [detail, setDetail] = useState<MailDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [remoteImagesLoadedOnce, setRemoteImagesLoadedOnce] = useState(false);
  const [trustingSender, setTrustingSender] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerDraft, setComposerDraft] = useState<ComposerInitialDraft | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const goBack = useCallback(() => {
    router.push(fromQuery ? `/mail?${fromQuery}` : '/mail');
  }, [router, fromQuery]);

  const loadDetail = useCallback(async (id: string, loadRemoteImages = false) => {
    setLoading(true);
    setError(null);
    try {
      const qs = loadRemoteImages ? '?loadRemoteImages=1' : '';
      const res = await bffRequest<MailDetail>(
        `/api/mail/messages/${encodeURIComponent(id)}${qs}`,
      );
      setDetail(res.data);
      setRemoteImagesLoadedOnce(loadRemoteImages);
      if (res.data.isUnread) {
        void bffRequest('/api/mail/messages/batch', {
          method: 'PATCH',
          body: JSON.stringify({ ids: [id], action: 'mark_read' }),
        }).catch(() => {});
      }
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '加载邮件详情失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (messageId) {
      void loadDetail(messageId, false);
    }
  }, [messageId, loadDetail]);

  const handleAction = async (action: BatchMailAction) => {
    if (!detail) return;
    try {
      await bffRequest('/api/mail/messages/batch', {
        method: 'PATCH',
        body: JSON.stringify({ ids: [detail.id], action }),
      });
      if (action === 'archive' || action === 'trash' || action === 'spam') {
        goBack();
        return;
      }
      await loadDetail(detail.id, remoteImagesLoadedOnce);
    } catch (err) {
      setNotice(err instanceof BffClientError ? err.message : '操作失败');
    }
  };

  const handleReply = (mode: 'reply' | 'reply_all' | 'forward') => {
    if (!detail) return;
    const matched = resolveReplyIdentity(user.authorizedMailboxes, detail);
    const owned = buildSenderIdentityOptions(user.authorizedMailboxes).map((o) => o.address);
    const replyData = buildReplyDraftContent(mode, detail, owned);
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
  };

  const handleTrustSender = async () => {
    if (!detail) return;
    setTrustingSender(true);
    try {
      await bffRequest('/api/mail/trusted-senders', {
        method: 'POST',
        body: JSON.stringify({ senderAddress: detail.from.address }),
      });
      await loadDetail(detail.id, true);
    } finally {
      setTrustingSender(false);
    }
  };

  return (
    <div className="relative flex h-full flex-col overflow-hidden">
      {notice && (
        <div className="border-b border-status-danger-fg/20 bg-status-danger-bg px-4 py-2 text-xs text-status-danger-fg">
          {notice}
        </div>
      )}
      <MailReader
        detail={detail}
        loading={loading}
        error={error}
        remoteImagesLoadedOnce={remoteImagesLoadedOnce}
        trustingSender={trustingSender}
        showBackButton
        onBack={goBack}
        onRetry={() => void loadDetail(messageId, remoteImagesLoadedOnce)}
        onSelectThreadMessage={(id) =>
          router.replace(
            `/mail/thread/${encodeURIComponent(id)}${fromQuery ? `?from=${encodeURIComponent(fromQuery)}` : ''}`,
          )
        }
        onAction={(action) => void handleAction(action)}
        onReply={handleReply}
        onLoadRemoteImagesOnce={() => {
          if (detail) void loadDetail(detail.id, true);
        }}
        onTrustSender={() => void handleTrustSender()}
      />
      <TiptapComposer
        open={composerOpen}
        mailboxes={user.authorizedMailboxes}
        initialDraft={composerDraft}
        onClose={() => setComposerOpen(false)}
        onSent={({ fromAddress, to }) => {
          setNotice(`邮件已通过 ${fromAddress} 发送至 ${to.join(', ')}`);
        }}
      />
    </div>
  );
}

export default function MailThreadPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-full items-center justify-center p-8 text-xs text-muted-foreground">
          正在加载邮件会话...
        </div>
      }
    >
      <ThreadDetailContent />
    </Suspense>
  );
}
