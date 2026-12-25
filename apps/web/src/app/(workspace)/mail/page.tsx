'use client';

import React from 'react';
import Link from 'next/link';
import { Inbox, Lock, MailPlus, ShieldCheck } from 'lucide-react';
import { useCurrentUser } from '@/components/layout/workspace-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DomainBadge } from '@/components/ui/domain-badge';

export default function MailWorkspacePage() {
  const user = useCurrentUser();
  const isAdmin = user.role === 'owner' || user.role === 'admin';

  return (
    <div className="flex h-full flex-col gap-3 p-4 lg:flex-row">
      {/* Middle Pane Placeholder: Unified Mail List (Reserved for T7) */}
      <section className="surface-card flex w-full flex-col overflow-hidden lg:w-[340px] lg:shrink-0">
        <div className="border-b border-border px-4 py-3">
          <div className="flex items-center justify-between">
            <h1 className="text-sm font-semibold text-foreground">全部收件箱 · Unified</h1>
            <Badge variant="neutral">T7 接入就绪</Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            已授权 {user.authorizedMailboxes.length} 个多域名邮箱账号
          </p>
        </div>

        <div className="flex-1 space-y-2 overflow-y-auto p-3">
          {user.authorizedMailboxes.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-full bg-surface-subtle text-muted-foreground">
                <Inbox className="h-5 w-5" strokeWidth={1.5} />
              </div>
              <div className="text-xs font-medium text-foreground">暂未绑定授权邮箱</div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                请先在多域名管理台完成域名 DNS 巡检并创建邮箱账号，授权后将自动聚合至此视图。
              </p>
              {isAdmin && (
                <Link href="/admin/mailboxes">
                  <Button variant="primary" size="sm">
                    前往管理邮箱账号
                  </Button>
                </Link>
              )}
            </div>
          ) : (
            user.authorizedMailboxes.map((mbx) => (
              <div
                key={mbx.id}
                className="rounded-card border border-border bg-surface-subtle/60 p-3 transition-colors hover:bg-background"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-semibold text-foreground">
                    {mbx.displayName}
                  </span>
                  <DomainBadge domainName={mbx.domainName} badgeColor={mbx.badgeColor} />
                </div>
                <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                  {mbx.address}
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Right Pane Placeholder: Safe Reading & Composer Slot (Reserved for T7) */}
      <section className="surface-card flex flex-1 flex-col items-center justify-center p-8 text-center">
        <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary text-primary-foreground shadow-card">
          <MailPlus className="h-6 w-6" strokeWidth={1.5} />
        </div>
        <h2 className="text-base font-bold tracking-tight text-foreground">
          统一收件箱工作区骨架已就绪（面向 T7）
        </h2>
        <p className="mt-2 max-w-md text-xs leading-relaxed text-muted-foreground">
          当前已完成 T6 三栏浮层壳层、Monochrome Noir 设计 Token、HttpOnly 会话与 TOTP MFA 鉴权，以及
          <code className="mx-1 rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px]">
            authorizedMailboxes
          </code>
          授权模型。阶段二 T7 将直接在此挂载 Stalwart JMAP 聚合查询、DOMPurify 沙箱读信、Tiptap 写信器与 SSE 实时推送。
        </p>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-2 text-[11px] text-muted-foreground">
          <Badge variant="success">
            <ShieldCheck className="h-3 w-3" strokeWidth={1.6} />
            零凭据浏览器边界
          </Badge>
          <Badge variant="neutral">
            <Lock className="h-3 w-3" strokeWidth={1.6} />
            API 契约对齐 bff-api-contracts.md
          </Badge>
        </div>

        {isAdmin && (
          <div className="mt-6 flex flex-wrap justify-center gap-2.5">
            <Link href="/admin/domains">
              <Button variant="primary" size="md">
                进入多域名与 DNS 巡检
              </Button>
            </Link>
            <Link href="/admin/mailboxes">
              <Button variant="secondary" size="md">
                管理邮箱账号与白名单
              </Button>
            </Link>
          </div>
        )}
      </section>
    </div>
  );
}
