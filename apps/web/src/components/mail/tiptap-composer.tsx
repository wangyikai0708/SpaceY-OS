'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import ImageExtension from '@tiptap/extension-image';
import Placeholder from '@tiptap/extension-placeholder';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  AlertTriangle,
  Bold,
  Code2,
  Heading2,
  Image as ImageIcon,
  Italic,
  Link2,
  List,
  ListOrdered,
  Lock,
  Maximize2,
  Minimize2,
  Minus,
  Paperclip,
  Quote,
  Save,
  Send,
  Strikethrough,
  Trash2,
  Underline as UnderlineIcon,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type {
  DraftMailResponse,
  MailboxSummary,
  UploadedAttachment,
} from '@/lib/contracts';
import {
  applySignatureToHtml,
  buildSenderIdentityOptions,
  type SenderIdentityOption,
} from '@/lib/mail/composer-helpers';
import { cn, formatBytes, resolveDomainColor } from '@/lib/utils';

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export interface ComposerInitialDraft {
  mode: 'new' | 'reply' | 'reply_all' | 'forward';
  fromIdentityKey?: string;
  originalReplyDomain?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  initialBodyHtml: string;
  inReplyToMessageId?: string;
  draftId?: string;
}

export interface TiptapComposerProps {
  open: boolean;
  mailboxes: MailboxSummary[];
  initialDraft: ComposerInitialDraft | null;
  onClose: () => void;
  onSent: (info: { fromAddress: string; to: string[]; subject: string }) => void;
  onDraftSaved?: (draftId: string) => void;
}

function RecipientChipsInput({
  label,
  values,
  onChange,
  placeholder,
}: {
  label: string;
  values: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
}) {
  const [inputVal, setInputVal] = useState('');
  const [invalidHint, setInvalidHint] = useState<string | null>(null);

  const commit = (raw: string) => {
    const parts = raw
      .split(/[,;\s]+/)
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    if (parts.length === 0) return;

    const valid: string[] = [];
    const invalid: string[] = [];
    for (const p of parts) {
      if (EMAIL_REGEX.test(p)) valid.push(p);
      else invalid.push(p);
    }

    if (valid.length > 0) {
      onChange(Array.from(new Set([...values, ...valid])));
    }
    if (invalid.length > 0) {
      setInvalidHint(`格式无效：${invalid.join(', ')}`);
      setInputVal(invalid.join(' '));
    } else {
      setInvalidHint(null);
      setInputVal('');
    }
  };

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border/80 py-1.5 text-xs">
        <span className="w-11 shrink-0 font-medium text-muted-foreground">{label}</span>
        {values.map((addr) => (
          <span
            key={addr}
            className="inline-flex items-center gap-1 rounded-pill border border-border bg-surface-subtle px-2.5 py-0.5 text-[11px] font-medium text-foreground"
          >
            <span>{addr}</span>
            <button
              type="button"
              onClick={() => onChange(values.filter((v) => v !== addr))}
              aria-label={`移除 ${addr}`}
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        <input
          type="text"
          value={inputVal}
          onChange={(e) => {
            setInputVal(e.target.value);
            if (invalidHint) setInvalidHint(null);
          }}
          onBlur={() => {
            if (inputVal.trim()) commit(inputVal);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
              e.preventDefault();
              commit(inputVal);
            } else if (e.key === 'Backspace' && !inputVal && values.length > 0) {
              onChange(values.slice(0, -1));
            }
          }}
          placeholder={values.length === 0 ? placeholder : '继续添加...'}
          aria-label={label}
          className="min-w-[140px] flex-1 bg-transparent py-0.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
      </div>
      {invalidHint && (
        <div className="pl-12 text-[11px] text-status-danger-fg">{invalidHint}</div>
      )}
    </div>
  );
}

export function TiptapComposer({
  open,
  mailboxes,
  initialDraft,
  onClose,
  onSent,
  onDraftSaved,
}: TiptapComposerProps) {
  const identities = useMemo(() => buildSenderIdentityOptions(mailboxes), [mailboxes]);
  const [selectedIdentityKey, setSelectedIdentityKey] = useState<string>('');
  const [to, setTo] = useState<string[]>([]);
  const [cc, setCc] = useState<string[]>([]);
  const [bcc, setBcc] = useState<string[]>([]);
  const [showCcBcc, setShowCcBcc] = useState(false);
  const [subject, setSubject] = useState('');
  const [draftId, setDraftId] = useState<string | undefined>(undefined);
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [savingDraft, setSavingDraft] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [minimized, setMinimized] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [confirmEmptySubject, setConfirmEmptySubject] = useState(false);
  const [bodyVersion, setBodyVersion] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const inlineImageInputRef = useRef<HTMLInputElement | null>(null);
  const initializedRef = useRef<ComposerInitialDraft | null>(null);

  const selectedIdentity: SenderIdentityOption | null = useMemo(() => {
    return (
      identities.find((id) => id.key === selectedIdentityKey) ??
      identities.find((id) => id.canSend && id.sendingEnabled) ??
      identities[0] ??
      null
    );
  }, [identities, selectedIdentityKey]);

  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({
        link: {
          openOnClick: false,
          HTMLAttributes: {
            rel: 'noopener noreferrer nofollow',
            target: '_blank',
          },
        },
      }),
      Placeholder.configure({
        placeholder: '输入邮件正文（支持 Markdown 快捷输入，如 # 标题、**加粗**、- 列表、> 引用、``` 代码块）...',
      }),
      ImageExtension.configure({
        inline: true,
        allowBase64: true,
      }),
    ],
    content: '<p></p>',
    editorProps: {
      attributes: {
        class:
          'prose prose-sm max-w-none min-h-[190px] px-3.5 py-3 text-[13px] leading-relaxed text-foreground focus:outline-none',
      },
    },
    onUpdate: () => {
      setBodyVersion((v) => v + 1);
    },
  });

  // Sync state when a new compose/reply session opens
  useEffect(() => {
    if (!open || !initialDraft) {
      initializedRef.current = null;
      return;
    }
    if (initializedRef.current === initialDraft) return;
    initializedRef.current = initialDraft;

    const chosen =
      identities.find((i) => i.key === initialDraft.fromIdentityKey) ??
      identities.find((i) => i.canSend && i.sendingEnabled) ??
      identities[0] ??
      null;

    setSelectedIdentityKey(chosen?.key ?? '');
    setTo(initialDraft.to);
    setCc(initialDraft.cc);
    setBcc(initialDraft.bcc);
    setShowCcBcc(initialDraft.cc.length > 0 || initialDraft.bcc.length > 0);
    setSubject(initialDraft.subject);
    setDraftId(initialDraft.draftId);
    setAttachments([]);
    setLastSavedAt(null);
    setError(null);
    setMinimized(false);
    setConfirmEmptySubject(false);

    const htmlWithSig = applySignatureToHtml(
      initialDraft.initialBodyHtml || '<p></p>',
      chosen?.signatureHtml ?? '',
    );
    if (editor) {
      editor.commands.setContent(htmlWithSig);
    }
  }, [open, initialDraft, identities, editor]);

  // Swap signature automatically when user switches From identity
  const handleSelectIdentity = (nextKey: string) => {
    setSelectedIdentityKey(nextKey);
    const nextOpt = identities.find((i) => i.key === nextKey);
    if (editor && nextOpt) {
      const currentHtml = editor.getHTML();
      const updated = applySignatureToHtml(currentHtml, nextOpt.signatureHtml);
      editor.commands.setContent(updated);
    }
  };

  const totalAttachmentBytes = useMemo(
    () => attachments.reduce((sum, a) => sum + a.sizeBytes, 0),
    [attachments],
  );

  const handleSaveDraft = useCallback(
    async (silent = false) => {
      if (!selectedIdentity || !selectedIdentity.canSend) return;
      const htmlBody = editor?.getHTML() ?? '';
      const textBody = editor?.getText() ?? '';
      if (!subject.trim() && !textBody.trim() && to.length === 0) return;

      setSavingDraft(true);
      try {
        const res = await bffRequest<DraftMailResponse>('/api/mail/drafts', {
          method: 'PUT',
          body: JSON.stringify({
            draftId,
            fromMailboxId: selectedIdentity.mailboxId,
            fromAddress: selectedIdentity.address,
            to,
            cc,
            bcc,
            subject,
            htmlBody,
            textBody,
            inReplyToMessageId: initialDraft?.inReplyToMessageId,
            attachments: attachments.map((a) => ({
              blobId: a.blobId,
              filename: a.filename,
              mimeType: a.mimeType,
              sizeBytes: a.sizeBytes,
            })),
          }),
        });
        setDraftId(res.data.draftId);
        setLastSavedAt(res.data.savedAt);
        onDraftSaved?.(res.data.draftId);
      } catch (err) {
        if (!silent) {
          setError(err instanceof BffClientError ? err.message : '保存草稿失败');
        }
      } finally {
        setSavingDraft(false);
      }
    },
    [selectedIdentity, editor, subject, to, cc, bcc, draftId, initialDraft, attachments, onDraftSaved],
  );

  // 3-second debounced auto-save
  useEffect(() => {
    if (!open || !selectedIdentity || !selectedIdentity.canSend) return;
    if (!subject.trim() && to.length === 0 && bodyVersion === 0) return;
    const timer = setTimeout(() => {
      void handleSaveDraft(true);
    }, 3_000);
    return () => clearTimeout(timer);
  }, [open, selectedIdentity, subject, to, cc, bcc, bodyVersion, handleSaveDraft]);

  const handleUploadFiles = async (files: FileList | File[], inline = false) => {
    if (!selectedIdentity) {
      setError('请先选择有效的发件邮箱身份');
      return;
    }
    const list = Array.from(files);
    if (list.length === 0) return;

    let runningTotal = totalAttachmentBytes;
    for (const file of list) {
      if (runningTotal + file.size > MAX_ATTACHMENT_BYTES) {
        setError(`附件 ${file.name} 添加后将超出 25 MiB 单封总大小上限`);
        continue;
      }

      setUploadingCount((c) => c + 1);
      setError(null);
      try {
        const fd = new FormData();
        fd.append('file', file);
        fd.append('mailboxId', selectedIdentity.mailboxId);
        fd.append('existingTotalBytes', String(runningTotal));
        if (inline) fd.append('inline', '1');

        const res = await fetch('/api/mail/attachments/upload', {
          method: 'POST',
          credentials: 'same-origin',
          body: fd,
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json?.error?.message ?? '附件上传失败');
        }
        const uploaded = json.data as UploadedAttachment;
        runningTotal += uploaded.sizeBytes;
        setAttachments((prev) => [...prev, uploaded]);

        if (inline && file.type.startsWith('image/') && editor) {
          editor.chain().focus().setImage({ src: uploaded.downloadUrl, alt: uploaded.filename }).run();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : '附件上传失败');
      } finally {
        setUploadingCount((c) => Math.max(0, c - 1));
      }
    }
  };

  const executeSend = async (allowEmptySubject: boolean) => {
    setError(null);
    if (!selectedIdentity) {
      setError('当前账号没有可用的发件邮箱身份');
      return;
    }
    if (!selectedIdentity.canSend) {
      setError(`邮箱 ${selectedIdentity.address} 当前为只读状态，禁止发送邮件`);
      return;
    }
    if (!selectedIdentity.sendingEnabled) {
      setError(
        selectedIdentity.dnsHealth === 'red'
          ? `域名 ${selectedIdentity.domainName} 的 DNS 必需项（MX / SPF / DKIM）尚未巡检通过，发信已锁定`
          : `域名 ${selectedIdentity.domainName} 的 DNS 必需项已通过，但发信开关当前已关闭，请先在域名详情页开启发信`,
      );
      return;
    }
    if (to.length === 0) {
      setError('请至少填写一位有效的收件人邮箱');
      return;
    }
    if (!subject.trim() && !allowEmptySubject) {
      setConfirmEmptySubject(true);
      return;
    }

    setSending(true);
    setConfirmEmptySubject(false);
    try {
      const htmlBody = editor?.getHTML() ?? '';
      const textBody = editor?.getText() ?? '';
      await bffRequest('/api/mail/send', {
        method: 'POST',
        body: JSON.stringify({
          fromMailboxId: selectedIdentity.mailboxId,
          fromAddress: selectedIdentity.address,
          to,
          cc,
          bcc,
          subject: subject.trim() || '（无主题）',
          htmlBody,
          textBody,
          inReplyToMessageId: initialDraft?.inReplyToMessageId,
          draftId,
          attachments: attachments.map((a) => ({
            blobId: a.blobId,
            filename: a.filename,
            mimeType: a.mimeType,
            sizeBytes: a.sizeBytes,
          })),
        }),
      });
      onSent({
        fromAddress: selectedIdentity.address,
        to,
        subject: subject.trim() || '（无主题）',
      });
      onClose();
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '发送邮件失败，请稍后重试');
    } finally {
      setSending(false);
    }
  };

  const handleSetLink = () => {
    if (!editor) return;
    const current = editor.getAttributes('link').href as string | undefined;
    const url = window.prompt('输入链接地址（https://...）', current ?? 'https://');
    if (url === null) return;
    if (!url.trim()) {
      editor.chain().focus().unsetLink().run();
      return;
    }
    if (/^https?:\/\/|^mailto:/i.test(url.trim())) {
      editor.chain().focus().extendMarkRange('link').setLink({ href: url.trim() }).run();
    } else {
      setError('仅支持 http://、https:// 或 mailto: 链接协议');
    }
  };

  if (!open) return null;

  const isCrossDomainReply =
    Boolean(initialDraft?.originalReplyDomain) &&
    Boolean(selectedIdentity) &&
    initialDraft?.originalReplyDomain !== selectedIdentity?.domainName;

  const sendLockedByDns = Boolean(
    selectedIdentity && !selectedIdentity.sendingEnabled && selectedIdentity.dnsHealth === 'red',
  );
  const sendLockedBySwitch = Boolean(
    selectedIdentity && !selectedIdentity.sendingEnabled && selectedIdentity.dnsHealth !== 'red',
  );
  const sendLockedByDomain = sendLockedByDns || sendLockedBySwitch;
  const sendLockedByStatus = Boolean(selectedIdentity && !selectedIdentity.canSend);

  if (minimized) {
    return (
      <div className="fixed bottom-4 right-4 z-40 flex items-center gap-3 rounded-pill border border-border bg-primary px-4 py-2.5 text-xs font-semibold text-primary-foreground shadow-modal">
        <button
          type="button"
          onClick={() => setMinimized(false)}
          className="max-w-[220px] truncate text-left"
        >
          {subject.trim() || '新邮件草稿'}
        </button>
        <button
          type="button"
          onClick={() => setMinimized(false)}
          title="展开写信窗口"
          className="opacity-80 hover:opacity-100"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onClose}
          title="关闭写信窗口"
          className="opacity-80 hover:opacity-100"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <>
      <div
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            void executeSend(false);
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (e.dataTransfer.files.length > 0) {
            void handleUploadFiles(e.dataTransfer.files, false);
          }
        }}
        className={cn(
          'fixed z-40 flex flex-col overflow-hidden border border-border bg-surface-elevated shadow-modal transition-all',
          expanded
            ? 'inset-3 rounded-panel md:inset-8'
            : 'inset-0 rounded-none md:inset-auto md:bottom-4 md:right-4 md:h-[600px] md:w-[620px] md:rounded-[22px]',
        )}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border bg-surface-subtle/80 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold tracking-tight text-foreground">
              {initialDraft?.mode === 'reply'
                ? '回复邮件'
                : initialDraft?.mode === 'reply_all'
                  ? '回复全部'
                  : initialDraft?.mode === 'forward'
                    ? '转发邮件'
                    : '写新邮件'}
            </span>
            {savingDraft ? (
              <span className="text-[11px] text-muted-foreground">自动保存中...</span>
            ) : lastSavedAt ? (
              <span className="tabular-nums-strict text-[11px] text-muted-foreground">
                已自动保存{' '}
                {new Intl.DateTimeFormat('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                  hour12: false,
                }).format(new Date(lastSavedAt))}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setMinimized(true)}
              title="最小化"
              className="hidden h-7 w-7 items-center justify-center rounded-pill text-muted-foreground hover:bg-muted hover:text-foreground md:flex"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              title={expanded ? '还原窗口大小' : '全屏展开'}
              className="hidden h-7 w-7 items-center justify-center rounded-pill text-muted-foreground hover:bg-muted hover:text-foreground md:flex"
            >
              {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              onClick={onClose}
              title="关闭"
              aria-label="关闭写信窗口"
              className="flex h-7 w-7 items-center justify-center rounded-pill text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Form Headers: From, To, Cc/Bcc, Subject */}
        <div className="space-y-1 px-4 pt-2.5">
          {/* From Identity Selector */}
          <div className="flex flex-wrap items-center gap-2 border-b border-border/80 py-1.5 text-xs">
            <label htmlFor="composer-from-select" className="w-11 shrink-0 font-medium text-muted-foreground">
              发件人
            </label>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {selectedIdentity && (
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{
                    backgroundColor: resolveDomainColor(selectedIdentity.badgeColor).dotHex,
                  }}
                />
              )}
              <select
                id="composer-from-select"
                data-testid="composer-from-select"
                value={selectedIdentity?.key ?? ''}
                onChange={(e) => handleSelectIdentity(e.target.value)}
                className="w-full truncate bg-transparent text-xs font-medium text-foreground focus:outline-none"
              >
                {identities.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.displayName} &lt;{opt.address}&gt;
                    {opt.isAlias ? ' (别名)' : ''}
                    {!opt.sendingEnabled
                      ? opt.dnsHealth === 'red'
                        ? ' [DNS 必需项未通 · 锁定]'
                        : ' [发信开关已关闭]'
                      : ''}
                    {!opt.canSend ? ' [只读]' : ''}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              onClick={() => setShowCcBcc((v) => !v)}
              className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {showCcBcc ? '隐藏抄送' : '抄送 / 密送'}
            </button>
          </div>

          {/* Domain DNS Lock / Switch-Off / Cross-domain Warning Banners */}
          {sendLockedByDns && selectedIdentity && (
            <div
              data-testid="dns-lock-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-status-danger-fg/20 bg-status-danger-bg px-3 py-2 text-[11px] text-status-danger-fg"
            >
              <span className="flex items-center gap-1.5">
                <Lock className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
                <span>
                  域名 <strong>{selectedIdentity.domainName}</strong> 的 DNS 必需项（MX / SPF / DKIM）尚未巡检通过，发信已锁定。
                </span>
              </span>
              <Link
                href={`/admin/domains/${selectedIdentity.domainId}`}
                className="font-semibold underline underline-offset-2"
              >
                前往 DNS 巡检
              </Link>
            </div>
          )}

          {sendLockedBySwitch && selectedIdentity && (
            <div
              data-testid="dns-lock-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-status-warning-fg/25 bg-status-warning-bg px-3 py-2 text-[11px] text-status-warning-fg"
            >
              <span className="flex items-center gap-1.5">
                <Lock className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
                <span>
                  域名 <strong>{selectedIdentity.domainName}</strong> 的 DNS 必需项已通过（当前
                  {selectedIdentity.dnsHealth === 'yellow' ? '黄灯' : '绿灯'}），但发信开关尚未开启，暂无法发信。
                </span>
              </span>
              <Link
                href={`/admin/domains/${selectedIdentity.domainId}`}
                className="font-semibold underline underline-offset-2"
              >
                前往开启发信
              </Link>
            </div>
          )}

          {sendLockedByStatus && selectedIdentity && (
            <div className="flex items-center gap-1.5 rounded-control border border-status-warning-fg/25 bg-status-warning-bg px-3 py-2 text-[11px] text-status-warning-fg">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
              <span>邮箱 {selectedIdentity.address} 当前为只读归档态，无法发送邮件。</span>
            </div>
          )}

          {isCrossDomainReply && selectedIdentity && (
            <div className="flex items-center gap-1.5 rounded-control border border-status-warning-fg/25 bg-status-warning-bg px-3 py-1.5 text-[11px] text-status-warning-fg">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
              <span>
                注意：您已将回复域名从 {initialDraft?.originalReplyDomain} 切换为{' '}
                {selectedIdentity.domainName}，对应签名已自动替换。
              </span>
            </div>
          )}

          <RecipientChipsInput
            label="收件人"
            values={to}
            onChange={setTo}
            placeholder="输入收件人邮箱后按回车或逗号..."
          />

          {showCcBcc && (
            <>
              <RecipientChipsInput
                label="抄送"
                values={cc}
                onChange={setCc}
                placeholder="输入抄送地址..."
              />
              <RecipientChipsInput
                label="密送"
                values={bcc}
                onChange={setBcc}
                placeholder="输入密送地址..."
              />
            </>
          )}

          <div className="flex items-center gap-2 border-b border-border/80 py-1.5 text-xs">
            <label htmlFor="composer-subject-input" className="w-11 shrink-0 font-medium text-muted-foreground">
              主题
            </label>
            <input
              id="composer-subject-input"
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="输入邮件主题..."
              className="flex-1 bg-transparent py-0.5 text-xs font-medium text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
          </div>
        </div>

        {/* Tiptap Formatting Toolbar */}
        <div className="flex flex-wrap items-center gap-0.5 border-b border-border px-3 py-1.5">
          {[
            {
              icon: Bold,
              title: '加粗 (Ctrl+B)',
              active: editor?.isActive('bold'),
              onClick: () => editor?.chain().focus().toggleBold().run(),
            },
            {
              icon: Italic,
              title: '斜体 (Ctrl+I)',
              active: editor?.isActive('italic'),
              onClick: () => editor?.chain().focus().toggleItalic().run(),
            },
            {
              icon: UnderlineIcon,
              title: '下划线 (Ctrl+U)',
              active: editor?.isActive('underline'),
              onClick: () => editor?.chain().focus().toggleUnderline().run(),
            },
            {
              icon: Strikethrough,
              title: '删除线',
              active: editor?.isActive('strike'),
              onClick: () => editor?.chain().focus().toggleStrike().run(),
            },
            {
              icon: Heading2,
              title: '标题 (# )',
              active: editor?.isActive('heading', { level: 2 }),
              onClick: () => editor?.chain().focus().toggleHeading({ level: 2 }).run(),
            },
            {
              icon: List,
              title: '无序列表 (- )',
              active: editor?.isActive('bulletList'),
              onClick: () => editor?.chain().focus().toggleBulletList().run(),
            },
            {
              icon: ListOrdered,
              title: '有序列表 (1. )',
              active: editor?.isActive('orderedList'),
              onClick: () => editor?.chain().focus().toggleOrderedList().run(),
            },
            {
              icon: Quote,
              title: '引用 (> )',
              active: editor?.isActive('blockquote'),
              onClick: () => editor?.chain().focus().toggleBlockquote().run(),
            },
            {
              icon: Code2,
              title: '代码块 (```)',
              active: editor?.isActive('codeBlock'),
              onClick: () => editor?.chain().focus().toggleCodeBlock().run(),
            },
            {
              icon: Link2,
              title: '插入链接',
              active: editor?.isActive('link'),
              onClick: handleSetLink,
            },
          ].map((btn) => {
            const Icon = btn.icon;
            return (
              <button
                key={btn.title}
                type="button"
                title={btn.title}
                onClick={btn.onClick}
                className={cn(
                  'flex h-7 w-7 items-center justify-center rounded-pill transition-colors',
                  btn.active
                    ? 'bg-primary text-primary-foreground'
                    : 'text-foreground/75 hover:bg-muted hover:text-foreground',
                )}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={1.6} />
              </button>
            );
          })}

          <div className="mx-1 h-4 w-px bg-border" />

          <button
            type="button"
            title="插入内联图片"
            onClick={() => inlineImageInputRef.current?.click()}
            className="flex h-7 w-7 items-center justify-center rounded-pill text-foreground/75 hover:bg-muted hover:text-foreground"
          >
            <ImageIcon className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            title="添加普通附件（单封总上限 25 MiB）"
            onClick={() => fileInputRef.current?.click()}
            className="flex h-7 items-center gap-1 rounded-pill px-2 text-[11px] font-medium text-foreground/80 hover:bg-muted hover:text-foreground"
          >
            <Paperclip className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>附件</span>
          </button>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) void handleUploadFiles(e.target.files, false);
              e.target.value = '';
            }}
          />
          <input
            ref={inlineImageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="hidden"
            onChange={(e) => {
              if (e.target.files) void handleUploadFiles(e.target.files, true);
              e.target.value = '';
            }}
          />
        </div>

        {/* Rich Text Area */}
        <div className="flex-1 overflow-y-auto bg-background">
          <EditorContent editor={editor} />
        </div>

        {/* Attachment Chips */}
        {(attachments.length > 0 || uploadingCount > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border bg-surface-subtle/60 px-4 py-2">
            {attachments.map((att) => (
              <span
                key={att.blobId}
                className="inline-flex items-center gap-1.5 rounded-pill border border-border bg-background px-2.5 py-1 text-[11px] text-foreground"
              >
                <Paperclip className="h-3 w-3 text-muted-foreground" />
                <span className="max-w-[160px] truncate font-medium">{att.filename}</span>
                <span className="tabular-nums-strict text-[10px] text-muted-foreground">
                  {formatBytes(att.sizeBytes)}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setAttachments((prev) => prev.filter((item) => item.blobId !== att.blobId))
                  }
                  aria-label={`删除附件 ${att.filename}`}
                  className="text-muted-foreground hover:text-status-danger-fg"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </span>
            ))}
            {uploadingCount > 0 && (
              <span className="text-[11px] text-muted-foreground">
                正在上传 {uploadingCount} 个附件...
              </span>
            )}
            <span className="tabular-nums-strict ml-auto text-[10px] text-muted-foreground">
              {formatBytes(totalAttachmentBytes)} / 25 MB
            </span>
          </div>
        )}

        {/* Error Banner */}
        {error && (
          <div className="border-t border-status-danger-fg/20 bg-status-danger-bg px-4 py-2 text-xs text-status-danger-fg">
            {error}
          </div>
        )}

        {/* Footer Actions */}
        <div className="flex items-center justify-between gap-2 border-t border-border bg-surface-subtle/70 px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            <Button
              variant="primary"
              size="md"
              onClick={() => void executeSend(false)}
              disabled={sending || uploadingCount > 0 || sendLockedByDomain || sendLockedByStatus}
              title="发送邮件 (Cmd/Ctrl + Enter)"
            >
              <Send className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>{sending ? '发送中...' : '发送邮件'}</span>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void handleSaveDraft(false)}
              disabled={savingDraft || sendLockedByStatus}
            >
              <Save className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>存草稿</span>
            </Button>
          </div>

          <span className="hidden text-[11px] text-muted-foreground sm:inline">
            支持拖拽附件 · Cmd/Ctrl + Enter 快捷发送
          </span>
        </div>
      </div>

      {/* Empty Subject Confirmation */}
      <Modal
        open={confirmEmptySubject}
        onClose={() => setConfirmEmptySubject(false)}
        title="未填写邮件主题"
        description="您尚未输入邮件主题，是否仍以「（无主题）」直接发送？"
      >
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={() => setConfirmEmptySubject(false)}>
            返回填写主题
          </Button>
          <Button variant="primary" size="sm" onClick={() => void executeSend(true)}>
            确认无主题发送
          </Button>
        </div>
      </Modal>
    </>
  );
}
