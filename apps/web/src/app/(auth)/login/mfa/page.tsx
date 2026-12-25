'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft, Check, Copy, KeyRound, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { MfaEnrollData } from '@/lib/contracts';

function MfaPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const enrollMode = searchParams.get('enroll') === '1';
  const redirectTo = searchParams.get('redirect') || '/admin/overview';

  const [enrollment, setEnrollment] = useState<MfaEnrollData | null>(null);
  const [loadingEnroll, setLoadingEnroll] = useState(enrollMode);
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enrollMode) return;
    let active = true;
    setLoadingEnroll(true);
    bffRequest<MfaEnrollData>('/api/auth/mfa/enroll', { method: 'POST' })
      .then((res) => {
        if (active) setEnrollment(res.data);
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof BffClientError ? err.message : '初始化 TOTP 绑定失败，请重新登录');
        }
      })
      .finally(() => {
        if (active) setLoadingEnroll(false);
      });
    return () => {
      active = false;
    };
  }, [enrollMode]);

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await bffRequest('/api/auth/mfa/verify', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      router.replace(redirectTo);
      router.refresh();
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '验证失败，请核对动态码后重试');
    } finally {
      setSubmitting(false);
    }
  };

  const copyText = async (text: string, type: 'key' | 'codes') => {
    await navigator.clipboard.writeText(text);
    if (type === 'key') {
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 1800);
    } else {
      setCopiedCodes(true);
      setTimeout(() => setCopiedCodes(false), 1800);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <div className="frosted-panel w-full max-w-[480px] p-7">
        <div className="mb-5 flex items-center justify-between">
          <Link
            href="/login"
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>返回登录</span>
          </Link>
          <span className="inline-flex items-center gap-1 rounded-pill bg-background px-2.5 py-1 text-[11px] font-medium text-foreground/80 shadow-card">
            <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>TOTP 双因素安全校验</span>
          </span>
        </div>

        <h1 className="text-lg font-bold tracking-tight text-foreground">
          {enrollMode ? '首次登录 · 绑定 TOTP 认证器' : '输入 6 位动态验证码'}
        </h1>
        <p className="mt-1 text-xs text-muted-foreground">
          {enrollMode
            ? '管理员账号需启用 TOTP MFA。请使用 1Password / Google Authenticator / Authy 扫描下方二维码，并妥善保存一次性恢复码。'
            : useRecovery
              ? '请输入您保存的 8 位一次性恢复码（如 ABCD-EFGH），使用后立即作废。'
              : '请打开您的身份验证器 App，输入当前显示的 6 位数字动态码。'}
        </p>

        {enrollMode && (
          <div className="mt-5 space-y-4">
            {loadingEnroll ? (
              <div className="surface-card flex h-48 items-center justify-center text-xs text-muted-foreground">
                正在生成加密 TOTP 密钥与二维码...
              </div>
            ) : enrollment ? (
              <>
                <div className="surface-card flex flex-col items-center gap-3 p-4 sm:flex-row">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={enrollment.qrCodeDataUrl}
                    alt="TOTP MFA QR Code"
                    className="h-36 w-36 rounded-control border border-border bg-white p-1.5"
                  />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="text-xs font-semibold text-foreground">手动录入密钥（Base32）</div>
                    <div className="rounded-control bg-surface-subtle px-3 py-2 font-mono text-[11px] break-all text-foreground">
                      {enrollment.secret}
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => copyText(enrollment.secret, 'key')}
                    >
                      {copiedKey ? (
                        <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                      ) : (
                        <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                      )}
                      <span>{copiedKey ? '已复制密钥' : '复制 Base32 密钥'}</span>
                    </Button>
                  </div>
                </div>

                <div className="surface-card p-4">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-xs font-semibold text-foreground">
                      一次性恢复码（仅展示一次，请离线保存）
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => copyText(enrollment.recoveryCodes.join('\n'), 'codes')}
                    >
                      {copiedCodes ? (
                        <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                      ) : (
                        <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                      )}
                      <span>{copiedCodes ? '已复制' : '复制全部'}</span>
                    </Button>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
                    {enrollment.recoveryCodes.map((rc) => (
                      <div
                        key={rc}
                        className="rounded-control bg-surface-subtle px-2.5 py-1.5 text-center text-foreground/90"
                      >
                        {rc}
                      </div>
                    ))}
                  </div>
                </div>
              </>
            ) : null}
          </div>
        )}

        <form onSubmit={handleVerify} className="mt-5 space-y-4">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground/85" htmlFor="mfaCode">
              {useRecovery ? '一次性恢复码' : '6 位 TOTP 动态验证码'}
            </label>
            <Input
              id="mfaCode"
              autoFocus
              inputMode={useRecovery ? 'text' : 'numeric'}
              autoComplete="one-time-code"
              placeholder={useRecovery ? 'XXXX-XXXX' : '000000'}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className="text-center font-mono text-base tracking-[0.25em]"
              required
            />
          </div>

          {error && (
            <div className="rounded-control border border-status-danger-fg/20 bg-status-danger-bg px-3.5 py-2.5 text-xs text-status-danger-fg">
              {error}
            </div>
          )}

          <Button type="submit" variant="primary" size="lg" className="w-full" disabled={submitting}>
            {submitting
              ? '正在校验...'
              : enrollMode
                ? '确认绑定并进入工作台'
                : '验证并登录'}
          </Button>
        </form>

        {!enrollMode && (
          <div className="mt-4 text-center">
            <button
              type="button"
              onClick={() => {
                setUseRecovery((v) => !v);
                setCode('');
                setError(null);
              }}
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              <KeyRound className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>{useRecovery ? '改用 6 位 TOTP 动态码' : '设备丢失？使用 8 位一次性恢复码'}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export default function MfaPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-canvas" />}>
      <MfaPageInner />
    </Suspense>
  );
}
