'use client';

import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { inspectPasswordAscii } from '@/lib/password-policy';

export function PasswordAsciiWarning({
  password,
  showHelper = true,
}: {
  password: string;
  showHelper?: boolean;
}) {
  const result = inspectPasswordAscii(password);

  if (result.hasNonAscii && result.warningMessage) {
    return (
      <div
        role="alert"
        data-testid="password-non-ascii-warning"
        className="flex items-start gap-2 rounded-control border border-status-danger-fg/25 bg-status-danger-bg px-3 py-2 text-[11px] leading-relaxed text-status-danger-fg"
      >
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
        <span>{result.warningMessage}</span>
      </div>
    );
  }

  if (!showHelper) return null;

  return (
    <p className="text-[11px] text-muted-foreground">
      请仅使用半角 ASCII 字符（英文大小写、数字与英文标点），避免误输中文标点导致第三方 IMAP/SMTP 客户端认证失败。
    </p>
  );
}
