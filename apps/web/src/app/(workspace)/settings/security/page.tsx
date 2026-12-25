'use client';

import React, { useState } from 'react';
import { Check, Copy, KeyRound, ShieldCheck } from 'lucide-react';
import { useCurrentUser } from '@/components/layout/workspace-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { MfaEnrollData } from '@/lib/contracts';

export default function SecuritySettingsPage() {
  const user = useCurrentUser();
  const [mfaEnabled, setMfaEnabled] = useState(user.mfaEnabled);
  const [enrollment, setEnrollment] = useState<MfaEnrollData | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [loadingMfa, setLoadingMfa] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [savingPwd, setSavingPwd] = useState(false);

  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const handleStartEnroll = async () => {
    setLoadingMfa(true);
    setFeedback(null);
    try {
      const res = await bffRequest<MfaEnrollData>('/api/auth/mfa/enroll', { method: 'POST' });
      setEnrollment(res.data);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '生成 TOTP 密钥失败',
      });
    } finally {
      setLoadingMfa(false);
    }
  };

  const handleConfirmEnroll = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoadingMfa(true);
    setFeedback(null);
    try {
      await bffRequest('/api/auth/mfa/verify', {
        method: 'POST',
        body: JSON.stringify({ code: totpCode }),
      });
      setMfaEnabled(true);
      setEnrollment(null);
      setTotpCode('');
      setFeedback({ type: 'ok', text: 'TOTP MFA 密钥已验证并启用生效' });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '验证码无效，请重试',
      });
    } finally {
      setLoadingMfa(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPwd(true);
    setFeedback(null);
    try {
      await bffRequest('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setCurrentPassword('');
      setNewPassword('');
      setFeedback({ type: 'ok', text: '平台登录密码已更新' });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '修改密码失败',
      });
    } finally {
      setSavingPwd(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-3xl space-y-5 p-5 lg:p-6">
      <div>
        <h1 className="text-lg font-bold tracking-tight text-foreground">账号安全与 TOTP MFA</h1>
        <p className="mt-0.5 text-xs text-muted-foreground">
          管理您的平台登录密码与 RFC 6238 双因素身份认证器
        </p>
      </div>

      {feedback && (
        <div
          className={`rounded-card border px-4 py-3 text-xs ${
            feedback.type === 'ok'
              ? 'border-status-success-fg/20 bg-status-success-bg text-status-success-fg'
              : 'border-status-danger-fg/20 bg-status-danger-bg text-status-danger-fg'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* TOTP MFA Card */}
      <section className="surface-card space-y-4 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary text-primary-foreground">
              <ShieldCheck className="h-4 w-4" strokeWidth={1.6} />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-foreground">TOTP 双因素认证</h2>
              <p className="text-xs text-muted-foreground">
                使用 1Password / Google Authenticator / Authy 生成 6 位动态验证码
              </p>
            </div>
          </div>
          {mfaEnabled ? (
            <Badge variant="success">已启用</Badge>
          ) : (
            <Badge variant="warning">未启用</Badge>
          )}
        </div>

        {!enrollment ? (
          <Button variant="secondary" size="sm" onClick={handleStartEnroll} disabled={loadingMfa}>
            {loadingMfa ? '正在生成...' : mfaEnabled ? '重新绑定 TOTP 密钥与恢复码' : '立即绑定 TOTP MFA'}
          </Button>
        ) : (
          <div className="space-y-4 rounded-card bg-surface-subtle p-4">
            <div className="flex flex-col items-center gap-4 sm:flex-row">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={enrollment.qrCodeDataUrl}
                alt="TOTP QR"
                className="h-36 w-36 rounded-control border border-border bg-white p-1.5"
              />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="text-xs font-semibold">Base32 密钥</div>
                <div className="rounded-control bg-background px-3 py-2 font-mono text-[11px] break-all">
                  {enrollment.secret}
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={async () => {
                    await navigator.clipboard.writeText(enrollment.secret);
                    setCopiedSecret(true);
                    setTimeout(() => setCopiedSecret(false), 1600);
                  }}
                >
                  {copiedSecret ? (
                    <Check className="h-3.5 w-3.5" strokeWidth={1.6} />
                  ) : (
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.6} />
                  )}
                  <span>{copiedSecret ? '已复制' : '复制密钥'}</span>
                </Button>
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-xs font-semibold">新一次性恢复码（请离线妥善保存）</div>
              <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px] sm:grid-cols-4">
                {enrollment.recoveryCodes.map((rc) => (
                  <div key={rc} className="rounded-control bg-background px-2 py-1 text-center">
                    {rc}
                  </div>
                ))}
              </div>
            </div>

            <form onSubmit={handleConfirmEnroll} className="flex flex-wrap items-center gap-2">
              <Input
                required
                placeholder="输入 6 位动态码确认绑定"
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value)}
                className="max-w-[220px] font-mono"
              />
              <Button type="submit" variant="primary" size="sm" disabled={loadingMfa}>
                确认并激活
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setEnrollment(null)}>
                取消
              </Button>
            </form>
          </div>
        )}
      </section>

      {/* Password Change Card */}
      <section className="surface-card p-6">
        <div className="mb-4 flex items-center gap-2.5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-surface-subtle text-foreground">
            <KeyRound className="h-4 w-4" strokeWidth={1.6} />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-foreground">修改平台登录密码</h2>
            <p className="text-xs text-muted-foreground">使用 scrypt 强哈希存储，最少 10 位</p>
          </div>
        </div>

        <form onSubmit={handleChangePassword} className="max-w-md space-y-3.5">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">当前密码</label>
            <Input
              type="password"
              required
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">新密码（至少 10 位）</label>
            <Input
              type="password"
              required
              minLength={10}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
          </div>
          <Button type="submit" variant="primary" size="sm" disabled={savingPwd}>
            {savingPwd ? '更新中...' : '更新密码'}
          </Button>
        </form>
      </section>
    </div>
  );
}
