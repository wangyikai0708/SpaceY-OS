'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, CheckCircle2, Globe, MailPlus, Sparkles } from 'lucide-react';
import { DnsChecklist } from '@/components/admin/dns-checklist';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { DomainItem, OutboundChannel } from '@/lib/contracts';
import { DOMAIN_COLOR_PRESETS } from '@/lib/utils';

const QUOTA_PRESETS = [
  { label: '1 GB', bytes: 1 * 1024 * 1024 * 1024 },
  { label: '2 GB（推荐）', bytes: 2 * 1024 * 1024 * 1024 },
  { label: '5 GB', bytes: 5 * 1024 * 1024 * 1024 },
  { label: '10 GB', bytes: 10 * 1024 * 1024 * 1024 },
  { label: '不限', bytes: 0 },
];

export default function NewDomainWizardPage() {
  const router = useRouter();
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Step 1 form state
  const [name, setName] = useState('');
  const [brandName, setBrandName] = useState('');
  const [badgeColor, setBadgeColor] = useState('violet');
  const [outboundChannel, setOutboundChannel] = useState<OutboundChannel>('aws_ses_daily');
  const [defaultQuotaBytes, setDefaultQuotaBytes] = useState(2 * 1024 * 1024 * 1024);
  const [dkimSelector, setDkimSelector] = useState('s1');
  const [mailFromSubdomain, setMailFromSubdomain] = useState('mail');
  const [notes, setNotes] = useState('');

  // Created domain state
  const [createdDomain, setCreatedDomain] = useState<DomainItem | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [checkingDns, setCheckingDns] = useState(false);

  // Step 3 optional first mailbox state
  const [localPart, setLocalPart] = useState('hi');
  const [mbxDisplayName, setMbxDisplayName] = useState('');
  const [mbxPassword, setMbxPassword] = useState('');
  const [creatingMbx, setCreatingMbx] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const handleCreateDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await bffRequest<DomainItem>('/api/admin/domains', {
        method: 'POST',
        body: JSON.stringify({
          name,
          brandName: brandName || name,
          badgeColor,
          outboundChannel,
          defaultQuotaBytes,
          dkimSelector,
          mailFromSubdomain,
          notes,
        }),
      });
      setCreatedDomain(res.data);
      setMbxDisplayName(`${res.data.brandName} 主邮箱`);
      setStep(2);
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '创建域名失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecheckDns = async () => {
    if (!createdDomain) return;
    setCheckingDns(true);
    setError(null);
    try {
      const res = await bffRequest<DomainItem>(
        `/api/admin/domains/${createdDomain.id}/check-dns`,
        { method: 'POST' },
      );
      setCreatedDomain(res.data);
      if (res.data.dnsHealth !== 'red') {
        setNotice('必需的 MX / SPF / DKIM 记录已就绪，您可以继续创建首个邮箱账号！');
      }
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : 'DNS 实时巡检失败');
    } finally {
      setCheckingDns(false);
    }
  };

  const handleCreateFirstMailbox = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createdDomain) return;
    setCreatingMbx(true);
    setError(null);
    try {
      const res = await bffRequest('/api/admin/mailboxes', {
        method: 'POST',
        body: JSON.stringify({
          domainId: createdDomain.id,
          localPart,
          displayName: mbxDisplayName || `${localPart}@${createdDomain.name}`,
          password: mbxPassword,
          quotaBytes: createdDomain.defaultQuotaBytes,
        }),
      });
      if (res.meta?.warning) {
        setNotice(res.meta.warning);
      }
      router.push(`/admin/domains/${createdDomain.id}`);
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '创建首个邮箱失败');
    } finally {
      setCreatingMbx(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5 p-5 lg:p-6">
      <div className="flex items-center justify-between">
        <Link
          href="/admin/domains"
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
          <span>返回域名列表</span>
        </Link>

        {/* Stepper pills */}
        <div className="flex items-center gap-1.5">
          {[
            { num: 1, label: '1. 域名与品牌' },
            { num: 2, label: '2. DNS 绿灯巡检' },
            { num: 3, label: '3. 创建首个邮箱' },
          ].map((s) => (
            <span
              key={s.num}
              className={`rounded-pill px-3 py-1 text-[11px] font-semibold ${
                step === s.num
                  ? 'bg-primary text-primary-foreground'
                  : step > s.num
                    ? 'bg-status-success-bg text-status-success-fg'
                    : 'bg-background text-muted-foreground border border-border'
              }`}
            >
              {s.label}
            </span>
          ))}
        </div>
      </div>

      {error && (
        <div className="rounded-card border border-status-danger-fg/20 bg-status-danger-bg px-4 py-3 text-xs text-status-danger-fg">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-card border border-status-success-fg/20 bg-status-success-bg px-4 py-3 text-xs text-status-success-fg">
          {notice}
        </div>
      )}

      {/* Step 1: Domain & Brand Configuration */}
      {step === 1 && (
        <form onSubmit={handleCreateDomain} className="surface-card space-y-5 p-6">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary text-primary-foreground">
              <Globe className="h-4 w-4" strokeWidth={1.6} />
            </span>
            <div>
              <h1 className="text-base font-bold text-foreground">新增托管域名</h1>
              <p className="text-xs text-muted-foreground">
                将在本地 PostgreSQL 与树莓派 Stalwart 中同步注册该域名并生成推荐 DNS 清单
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">域名 *</label>
              <Input
                required
                placeholder="例如 brand-a.com"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">品牌显示名称 *</label>
              <Input
                required
                placeholder="例如 Brand A"
                value={brandName}
                onChange={(e) => setBrandName(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-foreground">品牌圆点色（统一收件箱识别）</label>
            <div className="flex flex-wrap gap-2">
              {DOMAIN_COLOR_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  onClick={() => setBadgeColor(preset.key)}
                  className={`inline-flex items-center gap-2 rounded-pill border px-3 py-1.5 text-xs font-medium transition-all ${
                    badgeColor === preset.key
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border bg-surface-subtle text-foreground/80 hover:bg-background'
                  }`}
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full border border-white/50"
                    style={{ backgroundColor: preset.dotHex }}
                  />
                  <span>{preset.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">默认出站发信通道</label>
              <select
                value={outboundChannel}
                onChange={(e) => setOutboundChannel(e.target.value as OutboundChannel)}
                className="flex h-10 w-full rounded-control border border-border bg-background px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
              >
                <option value="aws_ses_daily">AWS SES（主力日常）</option>
                <option value="resend_mvp">Resend（MVP 过渡）</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">DKIM Selector</label>
              <Input value={dkimSelector} onChange={(e) => setDkimSelector(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">MAIL FROM 子域前缀</label>
              <Input
                value={mailFromSubdomain}
                onChange={(e) => setMailFromSubdomain(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-foreground">新建邮箱默认存储配额</label>
            <div className="flex flex-wrap gap-2">
              {QUOTA_PRESETS.map((q) => (
                <button
                  key={q.label}
                  type="button"
                  onClick={() => setDefaultQuotaBytes(q.bytes)}
                  className={`rounded-pill border px-3 py-1.5 text-xs font-medium ${
                    defaultQuotaBytes === q.bytes
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border bg-surface-subtle text-foreground/80 hover:bg-background'
                  }`}
                >
                  {q.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">备注（可选）</label>
            <Textarea
              placeholder="用途说明，例如：对外商务沟通主域名"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Link href="/admin/domains">
              <Button variant="secondary">取消</Button>
            </Link>
            <Button type="submit" variant="primary" disabled={submitting}>
              {submitting ? '正在注册域名...' : '下一步：生成 DNS 清单'}
            </Button>
          </div>
        </form>
      )}

      {/* Step 2: Guided DNS Checklist & Live Inspection */}
      {step === 2 && createdDomain && (
        <div className="surface-card space-y-5 p-6">
          <div>
            <h1 className="text-base font-bold text-foreground">
              为 {createdDomain.name} 配置 DNS 记录并执行绿灯巡检
            </h1>
            <p className="mt-1 text-xs text-muted-foreground">
              请将下列 MX / SPF / DKIM / DMARC / Custom MAIL FROM 记录添加至 Cloudflare DNS，随后点击「一键实时巡检」。
            </p>
          </div>

          <DnsChecklist
            domainName={createdDomain.name}
            dnsHealth={createdDomain.dnsHealth}
            records={createdDomain.records}
            lastCheckedAt={createdDomain.lastCheckedAt}
            checking={checkingDns}
            onRecheck={handleRecheckDns}
          />

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <Link href={`/admin/domains/${createdDomain.id}`}>
              <Button variant="secondary">稍后配置，进入域名详情</Button>
            </Link>
            <Button variant="primary" onClick={() => setStep(3)}>
              下一步：创建首个邮箱账号
            </Button>
          </div>
        </div>
      )}

      {/* Step 3: Optional First Mailbox Creation */}
      {step === 3 && createdDomain && (
        <form onSubmit={handleCreateFirstMailbox} className="surface-card space-y-5 p-6">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary text-primary-foreground">
              <MailPlus className="h-4 w-4" strokeWidth={1.6} />
            </span>
            <div>
              <h1 className="text-base font-bold text-foreground">
                为 {createdDomain.name} 创建首个邮箱账号
              </h1>
              <p className="text-xs text-muted-foreground">
                将同步创建 Stalwart 邮箱并推送至 VPS Edge Spooler 边缘白名单
              </p>
            </div>
          </div>

          {createdDomain.dnsHealth === 'green' ? (
            <div className="flex items-center gap-2 rounded-control bg-status-success-bg px-3.5 py-2.5 text-xs text-status-success-fg">
              <CheckCircle2 className="h-4 w-4" strokeWidth={1.7} />
              <span>DNS 全部 5 项已绿灯通过，该域名已自动解锁日常发信能力。</span>
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-control bg-status-warning-bg px-3.5 py-2.5 text-xs text-status-warning-fg">
              <Sparkles className="h-4 w-4" strokeWidth={1.7} />
              <span>
                当前域名 DNS 处于 {createdDomain.dnsHealth.toUpperCase()} 状态，您可以先预建账号，待 DNS 生效后在域名详情页复检解锁发信。
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">邮箱地址 *</label>
              <div className="flex items-center gap-1.5">
                <Input
                  required
                  value={localPart}
                  onChange={(e) => setLocalPart(e.target.value)}
                  placeholder="hi"
                />
                <span className="shrink-0 font-mono text-xs text-muted-foreground">
                  @{createdDomain.name}
                </span>
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">发件人显示名 *</label>
              <Input
                required
                value={mbxDisplayName}
                onChange={(e) => setMbxDisplayName(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">
              邮箱初始密码（至少 10 位）*
            </label>
            <Input
              type="password"
              required
              minLength={10}
              value={mbxPassword}
              onChange={(e) => setMbxPassword(e.target.value)}
              placeholder="输入强密码（仅安全提交给 Stalwart）"
            />
          </div>

          <div className="flex justify-between pt-2">
            <Link href={`/admin/domains/${createdDomain.id}`}>
              <Button variant="secondary">跳过，前往域名详情</Button>
            </Link>
            <Button type="submit" variant="primary" disabled={creatingMbx}>
              {creatingMbx ? '正在创建并同步白名单...' : '创建邮箱并完成'}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
