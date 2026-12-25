'use client';

import React, { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Eye, EyeOff, Lock, Moon, Sparkles, Sun } from 'lucide-react';
import { useTheme } from '@/components/theme/theme-provider';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { LoginResponseData } from '@/lib/contracts';

function LoginFormInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const redirectTo = searchParams.get('redirect') || '/admin/overview';
  const { appearance, resolvedTheme, toggleMode } = useTheme();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const brandName = appearance.workspaceBrand?.appName || 'SpaceY Mail';
  const subtitle = appearance.workspaceBrand?.loginSubtitle || '统一管理您的全部自有域名邮箱';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await bffRequest<LoginResponseData>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      const data = res.data;
      if (data.nextStep === 'mfa') {
        router.push(`/login/mfa?redirect=${encodeURIComponent(redirectTo)}`);
        return;
      }
      if (data.nextStep === 'mfa_enroll') {
        router.push(`/login/mfa?enroll=1&redirect=${encodeURIComponent(redirectTo)}`);
        return;
      }
      router.replace(redirectTo);
      router.refresh();
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '登录请求失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col p-4">
      <div className="mx-auto flex w-full max-w-5xl items-center justify-between py-2">
        <div className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <Sparkles className="h-4 w-4" strokeWidth={1.6} />
          </span>
          <span className="text-[15px] font-bold tracking-tight">{brandName}</span>
        </div>
        <Button variant="secondary" size="sm" onClick={toggleMode}>
          {resolvedTheme === 'dark' ? (
            <>
              <Sun className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>浅色模式</span>
            </>
          ) : (
            <>
              <Moon className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>深色模式</span>
            </>
          )}
        </Button>
      </div>

      <div className="flex flex-1 items-center justify-center py-8">
        <div className="frosted-panel w-full max-w-[420px] p-7">
          <div className="mb-6 text-center">
            <div className="mx-auto mb-3.5 flex h-12 w-12 items-center justify-center rounded-2xl bg-primary text-primary-foreground shadow-card">
              <Lock className="h-5 w-5" strokeWidth={1.6} />
            </div>
            <h1 className="text-xl font-bold tracking-tight text-foreground">登录 {brandName}</h1>
            <p className="mt-1.5 text-xs text-muted-foreground">{subtitle}</p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground/85" htmlFor="email">
                邮箱账号 / 管理员账号
              </label>
              <Input
                id="email"
                type="email"
                autoComplete="username"
                required
                placeholder="admin@yourdomain.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground/85" htmlFor="password">
                密码
              </label>
              <div className="relative">
                <Input
                  id="password"
                  type={showPwd ? 'text' : 'password'}
                  autoComplete="current-password"
                  required
                  placeholder="输入登录密码"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowPwd((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-pill p-1 text-muted-foreground hover:text-foreground"
                  aria-label="切换密码可见性"
                >
                  {showPwd ? (
                    <EyeOff className="h-4 w-4" strokeWidth={1.5} />
                  ) : (
                    <Eye className="h-4 w-4" strokeWidth={1.5} />
                  )}
                </button>
              </div>
            </div>

            {error && (
              <div className="rounded-control border border-status-danger-fg/20 bg-status-danger-bg px-3.5 py-2.5 text-xs text-status-danger-fg">
                {error}
              </div>
            )}

            <Button type="submit" variant="primary" size="lg" className="w-full" disabled={submitting}>
              {submitting ? '正在验证身份...' : '登录并进入工作台'}
            </Button>
          </form>

          <p className="mt-5 text-center text-[11px] leading-relaxed text-muted-foreground">
            管理员首次登录若尚未启用 MFA，系统将自动引导完成 2 步 TOTP 认证器绑定。
          </p>
        </div>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-canvas" />}>
      <LoginFormInner />
    </Suspense>
  );
}
