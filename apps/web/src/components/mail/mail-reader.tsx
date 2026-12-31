'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Download,
  Forward,
  MailOpen,
  MailWarning,
  Paperclip,
  Reply,
  ReplyAll,
  ShieldCheck,
  ShieldX,
  Star,
  Trash2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DomainBadge } from '@/components/ui/domain-badge';
import { Modal } from '@/components/ui/modal';
import type { BatchMailAction, MailAttachmentItem, MailDetail } from '@/lib/contracts';
import { cn, formatBytes, formatDateTime } from '@/lib/utils';
import { SafeHtmlViewer } from './safe-html-viewer';

export interface MailReaderProps {
  detail: MailDetail | null;
  loading: boolean;
  error: string | null;
  remoteImagesLoadedOnce: boolean;
  trustingSender: boolean;
  showBackButton?: boolean;
  onBack?: () => void;
  onRetry?: () => void;
  onSelectThreadMessage?: (messageId: string) => void;
  onAction: (action: BatchMailAction) => void;
  onReply: (mode: 'reply' | 'reply_all' | 'forward') => void;
  onLoadRemoteImagesOnce: () => void;
  onTrustSender: () => void;
}

function authBadgeVariant(state: string): 'success' | 'danger' | 'warning' | 'neutral' {
  if (state === 'pass') return 'success';
  if (state === 'fail') return 'danger';
  if (state === 'neutral') return 'warning';
  return 'neutral';
}

export function MailReader({
  detail,
  loading,
  error,
  remoteImagesLoadedOnce,
  trustingSender,
  showBackButton = false,
  onBack,
  onRetry,
  onSelectThreadMessage,
  onAction,
  onReply,
  onLoadRemoteImagesOnce,
  onTrustSender,
}: MailReaderProps) {
  const [showAuthDetails, setShowAuthDetails] = useState(false);
  const [dangerousAttachment, setDangerousAttachment] = useState<MailAttachmentItem | null>(null);

  if (loading && !detail) {
    return (
      <div className="flex h-full flex-col gap-4 p-5">
        <div className="h-9 w-2/3 animate-pulse rounded-pill bg-muted/70" />
        <div className="h-24 animate-pulse rounded-card bg-muted/50" />
        <div className="flex-1 animate-pulse rounded-card bg-muted/40" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-full bg-status-danger-bg text-status-danger-fg">
          <AlertTriangle className="h-5 w-5" strokeWidth={1.5} />
        </div>
        <div className="text-sm font-semibold text-foreground">邮件内容加载失败</div>
        <p className="max-w-sm text-xs text-muted-foreground">{error}</p>
        {onRetry && (
          <Button variant="primary" size="sm" onClick={onRetry}>
            重新加载
          </Button>
        )}
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2.5 p-8 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-surface-subtle text-muted-foreground">
          <MailOpen className="h-5 w-5" strokeWidth={1.5} />
        </div>
        <div className="text-sm font-semibold text-foreground">选择一封邮件开始安全阅读</div>
        <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
          支持 <kbd className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px]">j</kbd> /{' '}
          <kbd className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px]">k</kbd> 快捷切换，
          <kbd className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px]">c</kbd> 写信，
          <kbd className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px]">?</kbd> 查看全部快捷键。
        </p>
      </div>
    );
  }

  const allAuthPass =
    detail.authVerification.spf === 'pass' &&
    detail.authVerification.dkim === 'pass' &&
    detail.authVerification.dmarc === 'pass';

  const anyAuthFail =
    detail.authVerification.spf === 'fail' ||
    detail.authVerification.dkim === 'fail' ||
    detail.authVerification.dmarc === 'fail';

  const triggerAttachmentDownload = (att: MailAttachmentItem) => {
    if (att.isDangerousExt) {
      setDangerousAttachment(att);
      return;
    }
    window.open(att.downloadUrl, '_blank', 'noopener,noreferrer');
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Top Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex items-center gap-1.5">
          {showBackButton && onBack && (
            <Button variant="ghost" size="icon" onClick={onBack} title="返回列表" aria-label="返回列表">
              <ArrowLeft className="h-4 w-4" strokeWidth={1.5} />
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onAction('archive')}
            title="归档 (e)"
          >
            <Archive className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span className="hidden sm:inline">归档</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onAction('spam')}
            title="标记垃圾邮件"
          >
            <MailWarning className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span className="hidden md:inline">垃圾</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onAction('trash')}
            title="移至回收站 (#)"
          >
            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span className="hidden sm:inline">删除</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onAction(detail.isUnread ? 'mark_read' : 'mark_unread')}
            title="切换已读/未读 (u)"
          >
            <MailOpen className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span className="hidden md:inline">{detail.isUnread ? '标为已读' : '标为未读'}</span>
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => onAction(detail.isStarred ? 'unstar' : 'star')}
            title="星标 (s)"
            aria-label={detail.isStarred ? '取消星标' : '添加星标'}
          >
            <Star
              className={cn(
                'h-4 w-4',
                detail.isStarred ? 'fill-amber-500 text-amber-500' : 'text-muted-foreground',
              )}
              strokeWidth={1.5}
            />
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          <Button variant="primary" size="sm" onClick={() => onReply('reply')} title="回复 (r)">
            <Reply className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>回复</span>
          </Button>
          <Button variant="secondary" size="sm" onClick={() => onReply('reply_all')} title="回复全部 (a)">
            <ReplyAll className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span className="hidden sm:inline">回复全部</span>
          </Button>
          <Button variant="secondary" size="sm" onClick={() => onReply('forward')} title="转发 (f)">
            <Forward className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span className="hidden sm:inline">转发</span>
          </Button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 space-y-4 overflow-y-auto p-4 lg:p-5">
        {/* Subject & Domain Badge */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h1 className="text-base font-bold leading-snug tracking-tight text-foreground lg:text-lg">
              {detail.subject}
            </h1>
            <DomainBadge
              domainName={detail.domainName}
              badgeColor={detail.domainBadgeColor}
              title={`归属收件箱：${detail.mailboxAddress}`}
            />
          </div>

          {/* Sender / Recipient Header Card */}
          <div className="surface-card space-y-2 p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="font-semibold text-foreground">
                    {detail.from.name || detail.from.address}
                  </span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    &lt;{detail.from.address}&gt;
                  </span>
                </div>
                <div className="text-[11px] text-muted-foreground">
                  <span>收件人：</span>
                  <span className="text-foreground/85">
                    {detail.to.map((t) => (t.name ? `${t.name} <${t.address}>` : t.address)).join('、') || detail.mailboxAddress}
                  </span>
                </div>
                {detail.cc.length > 0 && (
                  <div className="text-[11px] text-muted-foreground">
                    <span>抄送：</span>
                    <span className="text-foreground/85">
                      {detail.cc.map((c) => (c.name ? `${c.name} <${c.address}>` : c.address)).join('、')}
                    </span>
                  </div>
                )}
              </div>

              <div className="flex flex-col items-end gap-1">
                <span className="tabular-nums-strict text-[11px] text-muted-foreground">
                  {formatDateTime(detail.receivedAt)}
                </span>
                <button
                  type="button"
                  onClick={() => setShowAuthDetails((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-pill border border-border bg-surface-subtle px-2.5 py-0.5 text-[11px] font-medium text-foreground/80 transition-colors hover:bg-muted"
                >
                  {anyAuthFail ? (
                    <ShieldX className="h-3 w-3 text-status-danger-fg" strokeWidth={1.6} />
                  ) : (
                    <ShieldCheck
                      className={cn(
                        'h-3 w-3',
                        allAuthPass ? 'text-status-success-fg' : 'text-status-warning-fg',
                      )}
                      strokeWidth={1.6}
                    />
                  )}
                  <span>
                    {allAuthPass
                      ? 'SPF · DKIM · DMARC 通过'
                      : anyAuthFail
                        ? '安全验签存在异常'
                        : '查看邮件验签与路由'}
                  </span>
                  {showAuthDetails ? (
                    <ChevronUp className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                </button>
              </div>
            </div>

            {showAuthDetails && (
              <div className="mt-2 space-y-2 border-t border-border pt-2.5 text-[11px]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={authBadgeVariant(detail.authVerification.spf)}>
                    SPF: {detail.authVerification.spf.toUpperCase()}
                  </Badge>
                  <Badge variant={authBadgeVariant(detail.authVerification.dkim)}>
                    DKIM: {detail.authVerification.dkim.toUpperCase()}
                  </Badge>
                  <Badge variant={authBadgeVariant(detail.authVerification.dmarc)}>
                    DMARC: {detail.authVerification.dmarc.toUpperCase()}
                  </Badge>
                </div>
                <div className="grid grid-cols-1 gap-1 text-muted-foreground sm:grid-cols-2">
                  <div>
                    实际投递地址（Delivered-To）：
                    <code className="ml-1 font-mono text-foreground">{detail.deliveredTo}</code>
                  </div>
                  <div>
                    所属账号：
                    <code className="ml-1 font-mono text-foreground">{detail.mailboxAddress}</code>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Thread Conversation Switcher */}
        {detail.threadMessages && detail.threadMessages.length > 1 && (
          <div className="surface-card p-3">
            <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
              <span>同一会话共 {detail.threadMessages.length} 封邮件（点击切换查看）</span>
            </div>
            <div className="space-y-1.5">
              {detail.threadMessages.map((tm) => {
                const active = tm.id === detail.id;
                return (
                  <button
                    key={tm.id}
                    type="button"
                    onClick={() => onSelectThreadMessage?.(tm.id)}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-control px-3 py-2 text-left text-xs transition-all',
                      active
                        ? 'bg-primary text-primary-foreground font-semibold'
                        : 'bg-surface-subtle/80 text-foreground/80 hover:bg-muted',
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate">{tm.from.name || tm.from.address}</span>
                        {tm.hasAttachment && <Paperclip className="h-3 w-3 shrink-0 opacity-75" />}
                      </div>
                      <div
                        className={cn(
                          'truncate text-[11px]',
                          active ? 'text-primary-foreground/80' : 'text-muted-foreground',
                        )}
                      >
                        {tm.preview}
                      </div>
                    </div>
                    <span
                      className={cn(
                        'tabular-nums-strict shrink-0 text-[10px]',
                        active ? 'text-primary-foreground/80' : 'text-muted-foreground',
                      )}
                    >
                      {formatDateTime(tm.receivedAt)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Safe DOMPurify + Sandboxed Iframe Reader */}
        <SafeHtmlViewer
          sanitizedHtml={detail.sanitizedHtml}
          plainText={detail.plainText}
          blockedRemoteImageCount={detail.blockedRemoteImageCount}
          senderTrustedForImages={detail.senderTrustedForImages}
          remoteImagesLoadedOnce={remoteImagesLoadedOnce}
          senderAddress={detail.from.address}
          attachmentCount={detail.attachments.length}
          onLoadRemoteImagesOnce={onLoadRemoteImagesOnce}
          onTrustSender={onTrustSender}
          trustingSender={trustingSender}
        />

        {/* Attachments Section */}
        {detail.attachments.length > 0 && (
          <div className="surface-card space-y-2.5 p-4">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Paperclip className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>附件（{detail.attachments.length}）</span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {detail.attachments.map((att) => (
                <div
                  key={att.blobId}
                  className="flex items-center justify-between gap-2 rounded-control border border-border bg-surface-subtle/70 px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-foreground">
                        {att.filename}
                      </span>
                      {att.isDangerousExt && (
                        <Badge variant="danger" className="px-1.5 py-0 text-[10px]">
                          高风险
                        </Badge>
                      )}
                    </div>
                    <div className="tabular-nums-strict text-[11px] text-muted-foreground">
                      {formatBytes(att.sizeBytes)} · {att.mimeType}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => triggerAttachmentDownload(att)}
                    className="h-7 shrink-0 px-2.5 text-[11px]"
                  >
                    <Download className="h-3 w-3" strokeWidth={1.5} />
                    <span>下载</span>
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Bottom Quick Reply Bar */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button variant="primary" size="md" onClick={() => onReply('reply')}>
            <Reply className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>回复（自动使用 {detail.deliveredTo}）</span>
          </Button>
          <Button variant="secondary" size="md" onClick={() => onReply('reply_all')}>
            <ReplyAll className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>回复全部</span>
          </Button>
          <Button variant="secondary" size="md" onClick={() => onReply('forward')}>
            <Forward className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>转发</span>
          </Button>
        </div>
      </div>

      {/* High-Risk Attachment Download Confirmation Modal */}
      <Modal
        open={Boolean(dangerousAttachment)}
        onClose={() => setDangerousAttachment(null)}
        title="高风险附件下载二次确认"
        description="该文件属于可执行或脚本类型，请在确认发件人身份完全可信后再下载。"
      >
        {dangerousAttachment && (
          <div className="space-y-4">
            <div className="rounded-card border border-status-danger-fg/20 bg-status-danger-bg p-3.5 text-xs text-status-danger-fg">
              <div className="font-semibold">文件名：{dangerousAttachment.filename}</div>
              <div className="mt-1 opacity-90">
                类型：{dangerousAttachment.mimeType} · 大小：{formatBytes(dangerousAttachment.sizeBytes)}
              </div>
              <div className="mt-1 opacity-90">发件人：{detail.from.address}</div>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setDangerousAttachment(null)}>
                取消下载
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  const url = dangerousAttachment.downloadUrl;
                  setDangerousAttachment(null);
                  window.open(url, '_blank', 'noopener,noreferrer');
                }}
              >
                确认风险并继续下载
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
