'use client';

import React, { useMemo } from 'react';
import DOMPurify from 'dompurify';
import { FileText, Image as ImageIcon, Paperclip, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useTheme } from '@/components/theme/theme-provider';
import { Button } from '@/components/ui/button';
import {
  buildSandboxedEmailSrcDoc,
  hasRenderableEmailBody,
  isImageOnlyBlockedBody,
  plainTextToSafeHtml,
  sanitizeEmailHtmlWithPurifier,
} from '@/lib/sanitize/mail-html';

export interface SafeHtmlViewerProps {
  sanitizedHtml: string;
  plainText: string;
  blockedRemoteImageCount: number;
  senderTrustedForImages: boolean;
  remoteImagesLoadedOnce: boolean;
  senderAddress: string;
  attachmentCount?: number;
  onLoadRemoteImagesOnce: () => void;
  onTrustSender: () => void;
  trustingSender?: boolean;
}

export function SafeHtmlViewer({
  sanitizedHtml,
  plainText,
  blockedRemoteImageCount,
  senderTrustedForImages,
  remoteImagesLoadedOnce,
  senderAddress,
  attachmentCount = 0,
  onLoadRemoteImagesOnce,
  onTrustSender,
  trustingSender = false,
}: SafeHtmlViewerProps) {
  const { resolvedTheme } = useTheme();
  const allowRemoteImages = remoteImagesLoadedOnce || senderTrustedForImages;

  // Defense-in-depth client-side DOMPurify sanitization before rendering inside sandboxed iframe
  const clientCleaned = useMemo(() => {
    const sourceHtml = hasRenderableEmailBody(sanitizedHtml)
      ? sanitizedHtml
      : plainTextToSafeHtml(plainText);
    if (!sourceHtml.trim()) {
      return { html: '', blockedRemoteImageCount: 0 };
    }
    if (typeof window === 'undefined') {
      return { html: sourceHtml, blockedRemoteImageCount };
    }
    const res = sanitizeEmailHtmlWithPurifier(DOMPurify, sourceHtml, {
      allowRemoteImages,
    });
    return {
      html: res.html,
      blockedRemoteImageCount: Math.max(blockedRemoteImageCount, res.blockedRemoteImageCount),
    };
  }, [sanitizedHtml, plainText, allowRemoteImages, blockedRemoteImageCount]);

  const hasVisibleBody = useMemo(
    () => hasRenderableEmailBody(clientCleaned.html),
    [clientCleaned.html],
  );

  const srcDoc = useMemo(
    () =>
      hasVisibleBody
        ? buildSandboxedEmailSrcDoc({
            sanitizedHtml: clientCleaned.html,
            theme: resolvedTheme,
            allowRemoteImages,
          })
        : '',
    [hasVisibleBody, clientCleaned.html, resolvedTheme, allowRemoteImages],
  );

  const effectiveBlockedCount = allowRemoteImages ? 0 : clientCleaned.blockedRemoteImageCount;
  const imageOnlyBlocked = hasVisibleBody && isImageOnlyBlockedBody(clientCleaned.html, effectiveBlockedCount);

  if (!hasVisibleBody) {
    return (
      <div
        role="status"
        data-testid="empty-body-notice"
        className="flex items-start gap-3 rounded-card border border-border bg-surface-subtle/60 px-4 py-3.5 text-xs text-muted-foreground"
      >
        {attachmentCount > 0 ? (
          <Paperclip className="mt-0.5 h-4 w-4 shrink-0 text-foreground/70" strokeWidth={1.6} />
        ) : (
          <FileText className="mt-0.5 h-4 w-4 shrink-0 text-foreground/70" strokeWidth={1.6} />
        )}
        <div className="space-y-1">
          <div className="font-medium text-foreground">
            {attachmentCount > 0
              ? `此邮件无正文内容，仅包含 ${attachmentCount} 个附件`
              : '此邮件无正文内容'}
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {attachmentCount > 0
              ? '原始 MIME 报文不包含纯文本或 HTML 正文部分，请直接查看或下载下方附件。'
              : '原始邮件的纯文本与 HTML 正文均为空。'}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {effectiveBlockedCount > 0 && (
        <div
          role="status"
          data-testid="remote-image-banner"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-card border border-status-warning-fg/20 bg-status-warning-bg px-3.5 py-2.5 text-xs text-status-warning-fg"
        >
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0" strokeWidth={1.6} />
            <span>
              已拦截 <strong>{effectiveBlockedCount}</strong> 张外链图片以防追踪（隐藏真实 IP 与打开回执）
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              onClick={onLoadRemoteImagesOnce}
              className="h-7 px-2.5 text-[11px]"
            >
              <ImageIcon className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>仅本次显示图片</span>
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={onTrustSender}
              disabled={trustingSender}
              className="h-7 px-2.5 text-[11px]"
            >
              <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>{trustingSender ? '保存中...' : `始终信任 ${senderAddress}`}</span>
            </Button>
          </div>
        </div>
      )}

      {allowRemoteImages && senderTrustedForImages && (
        <div className="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
          <ShieldCheck className="h-3.5 w-3.5 text-status-success-fg" strokeWidth={1.6} />
          <span>已信任发件人 {senderAddress} 的外链图片 · 正文仍在沙箱隔离中渲染</span>
        </div>
      )}

      {imageOnlyBlocked && (
        <div
          role="status"
          data-testid="image-only-blocked-notice"
          className="rounded-control border border-border bg-surface-subtle/70 px-3.5 py-2 text-[11px] text-muted-foreground"
        >
          该邮件正文仅包含外链图片，已默认拦截以防追踪；如需查看完整内容，请点击上方「仅本次显示图片」或信任该发件人。
        </div>
      )}

      <div className="overflow-hidden rounded-card border border-border bg-background shadow-card">
        <iframe
          title="安全沙箱邮件正文"
          data-testid="safe-email-iframe"
          sandbox="allow-popups allow-popups-to-escape-sandbox"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          className="block min-h-[340px] w-full border-0 bg-background"
          style={{ height: '460px' }}
        />
      </div>
    </div>
  );
}
