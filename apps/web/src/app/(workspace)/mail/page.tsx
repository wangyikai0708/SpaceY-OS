import React, { Suspense } from 'react';
import { MailWorkspace } from '@/components/mail/mail-workspace';

export default function MailWorkspacePage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-full items-center justify-center p-8 text-xs text-muted-foreground">
          正在加载多域名统一收件箱...
        </div>
      }
    >
      <MailWorkspace />
    </Suspense>
  );
}
