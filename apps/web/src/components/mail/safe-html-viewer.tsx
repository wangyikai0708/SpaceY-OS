'use client';

import React, { useMemo } from 'react';
import DOMPurify from 'dompurify';
import { Image as ImageIcon, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useTheme } from '@/components/theme/theme-provider';
import { Button } from '@/components/ui/button';
import {
  buildSandboxedEmailSrcDoc,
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
  onLoadRemoteImagesOnce,
  onTrustSender,
  trustingSender = false,
}: SafeHtmlViewerProps) {
  const { resolvedTheme } = useTheme();
  const allowRemoteImages = remoteImagesLoadedOnce || senderTrustedForImages;

  // Defense-in-depth client-side DOMPurify sanitization before rendering inside sandboxed iframe
  const clientCleaned = useMemo(() => {
    const sourceHtml = sanitizedHtml.trim() ? sanitizedHtml : plainTextToSafeHtml(plainText);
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

  const srcDoc = useMemo(
    () =>
      buildSandboxedEmailSrcDoc({
        sanitizedHtml: clientCleaned.html,
        theme: resolvedTheme,
        allowRemoteImages,
      }),
    [clientCleaned.html, resolvedTheme, allowRemoteImages],
  );

  const effectiveBlockedCount = allowRemoteImages ? 0 : clientCleaned.blockedRemoteImageCount;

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
