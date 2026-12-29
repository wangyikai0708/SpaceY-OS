'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, CheckCircle2, Globe, KeyRound, MailPlus, Save, Sparkles } from 'lucide-react';
import { DnsChecklist } from '@/components/admin/dns-checklist';
import { PasswordAsciiWarning } from '@/components/admin/password-ascii-warning';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { DomainItem, OutboundChannel } from '@/lib/contracts';
import {
  getDefaultMailFromSubdomain,
  normalizeDkimTokenInput,
  summarizeDomainDnsLockState,
} from '@/lib/domain-dkim';
import { inspectPasswordAscii } from '@/lib/password-policy';
import { DOMAIN_COLOR_PRESETS } from '@/lib/utils';

const QUOTA_PRESETS = [
  { label: '1 GB', bytes: 1 * 1024 * 1024 * 1024 },
  { label: '2 GB（推荐）', bytes: 2 * 1024 * 1024 * 1024 },
  { label: '5 GB', bytes: 5 * 1024 * 1024 * 1024 },
  { label: '10 GB', bytes: 10 * 1024 * 1024 * 1024 },
  { label: '不限', bytes: 0 },
];

function padThreeTokens(tokens: string[]): [string, string, string] {
  return [tokens[0] ?? '', tokens[1] ?? '', tokens[2] ?? ''];
}

export default function NewDomainWizardPage() {
  const router = useRouter();
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Step 1 form state
  const [name, setName] = useState('');
  const [brandName, setBrandName] = useState('');
  const [badgeColor, setBadgeColor] = useState('violet');
  const [outboundChannel, setOutboundChannel] = useState<OutboundChannel>('aws_ses_daily');
  const [defaultQuotaBytes, setDefaultQuotaBytes] = useState(2 * 1024 * 1024 * 1024);
  const [sesDkimTokens, setSesDkimTokens] = useState<[string, string, string]>(['', '', '']);
  const [resendDkimSelector, setResendDkimSelector] = useState('resend');
  const [mailFromSubdomain, setMailFromSubdomain] = useState('bounce');
  const [notes, setNotes] = useState('');

  // Created domain state
  const [createdDomain, setCreatedDomain] = useState<DomainItem | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [savingTokens, setSavingTokens] = useState(false);
  const [checkingDns, setCheckingDns] = useState(false);
  const [enablingSending, setEnablingSending] = useState(false);

  // Step 3 optional first mailbox state
  const [localPart, setLocalPart] = useState('hi');
  const [mbxDisplayName, setMbxDisplayName] = useState('');
  const [mbxPassword, setMbxPassword] = useState('');
  const [creatingMbx, setCreatingMbx] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const mbxPasswordCheck = inspectPasswordAscii(mbxPassword);

  const handleChannelChange = (nextChannel: OutboundChannel) => {
    const prevDefault = getDefaultMailFromSubdomain(outboundChannel);
    const nextDefault = getDefaultMailFromSubdomain(nextChannel);
    setOutboundChannel(nextChannel);
    if (!mailFromSubdomain.trim() || mailFromSubdomain.trim().toLowerCase() === prevDefault) {
      setMailFromSubdomain(nextDefault);
    }
  };

  const updateSesToken = (index: 0 | 1 | 2, value: string) => {
    setSesDkimTokens((prev) => {
      const next: [string, string, string] = [...prev];
      next[index] = value;
      return next;
    });
  };

  const buildSubmittedDkimSelectors = (channel: OutboundChannel): string[] => {
    if (channel === 'aws_ses_daily') {
      return sesDkimTokens.map((t) => normalizeDkimTokenInput(t)).filter(Boolean);
    }
    const sel = normalizeDkimTokenInput(resendDkimSelector);
    return sel ? [sel] : ['resend'];
  };

  const handleCreateDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const dkimSelectors = buildSubmittedDkimSelectors(outboundChannel);
      const res = await bffRequest<DomainItem>('/api/admin/domains', {
        method: 'POST',
        body: JSON.stringify({
          name,
          brandName: brandName || name,
          badgeColor,
          outboundChannel,
          defaultQuotaBytes,
          dkimSelectors,
          mailFromSubdomain: mailFromSubdomain.trim() || getDefaultMailFromSubdomain(outboundChannel),
          notes,
        }),
      });
      setCreatedDomain(res.data);
      setSesDkimTokens(padThreeTokens(res.data.dkimSelectors));
      setMbxDisplayName(`${res.data.brandName} 主邮箱`);
      setStep(2);
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '创建域名失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveStep2Tokens = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createdDomain) return;
    setSavingTokens(true);
    setError(null);
    setNotice(null);
    try {
      const dkimSelectors = sesDkimTokens.map((t) => normalizeDkimTokenInput(t)).filter(Boolean);
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${createdDomain.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ dkimSelectors }),
      });
      setCreatedDomain(res.data);
      setSesDkimTokens(padThreeTokens(res.data.dkimSelectors));
      setNotice(
        res.data.dkimSelectors.length > 0
          ? `已保存 ${res.data.dkimSelectors.length} 个 AWS SES Easy DKIM token，请将下方 CNAME 添加至 Cloudflare（灰云 DNS Only）后点击「一键实时巡检」。`
          : '已清空 Easy DKIM token，请从 AWS SES 控制台复制真实 token 填入后再巡检。',
      );
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '保存 Easy DKIM token 失败');
    } finally {
      setSavingTokens(false);
    }
  };

  const handleRecheckDns = async () => {
    if (!createdDomain) return;
    setCheckingDns(true);
    setError(null);
    setNotice(null);
    try {
      const res = await bffRequest<DomainItem>(
        `/api/admin/domains/${createdDomain.id}/check-dns`,
        { method: 'POST' },
      );
      setCreatedDomain(res.data);
      const lock = summarizeDomainDnsLockState(res.data);
      if (res.data.dnsHealth === 'green' && res.data.sendingEnabled) {
        setNotice('DNS 全部 5 项已绿灯通过，该域名发信已自动解锁，您可以继续创建首个邮箱账号！');
      } else if (res.data.dnsHealth === 'yellow' && res.data.sendingEnabled) {
        const recText =
          lock.recommendedIssueLabels.length > 0
            ? `（建议稍后补全推荐项：${lock.recommendedIssueLabels.join('、')}）`
            : '';
        setNotice(`DNS 必需项（MX / SPF / DKIM）已全部通过，发信已自动解锁${recText}！`);
      } else if (lock.lockedBySwitch) {
        setNotice('DNS 必需项已通过，但发信开关当前处于关闭状态，可点击上方「立即开启发信」启用。');
      } else {
        setError(
          `当前 DNS 仍为红灯，发信已锁定（未通过必需项：${lock.failedRequiredLabels.join('、') || 'MX / SPF / DKIM'}），请按下方提示配置后复检。`,
        );
      }
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : 'DNS 实时巡检失败');
    } finally {
      setCheckingDns(false);
    }
  };

  const handleEnableSending = async () => {
    if (!createdDomain) return;
    setEnablingSending(true);
    setError(null);
    setNotice(null);
    try {
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${createdDomain.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ sendingEnabled: true }),
      });
      setCreatedDomain(res.data);
      setNotice('已手动开启该域名发信开关。');
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '开启发信失败');
    } finally {
      setEnablingSending(false);
    }
  };

  const handleCreateFirstMailbox = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createdDomain) return;
    if (mbxPasswordCheck.hasNonAscii) {
      setError(mbxPasswordCheck.warningMessage ?? '邮箱密码仅支持半角 ASCII 字符');
      return;
    }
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

  const step3LockSummary = createdDomain ? summarizeDomainDnsLockState(createdDomain) : null;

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

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">默认出站发信通道</label>
              <select
                value={outboundChannel}
                onChange={(e) => handleChannelChange(e.target.value as OutboundChannel)}
                className="flex h-10 w-full rounded-control border border-border bg-background px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
              >
                <option value="aws_ses_daily">AWS SES（主力日常）</option>
                <option value="resend_mvp">Resend（MVP 过渡）</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">
                Custom MAIL FROM 子域前缀
              </label>
              <Input
                value={mailFromSubdomain}
                onChange={(e) => setMailFromSubdomain(e.target.value)}
                placeholder={getDefaultMailFromSubdomain(outboundChannel)}
              />
              <p className="text-[11px] text-muted-foreground">
                新域名默认使用 {getDefaultMailFromSubdomain(outboundChannel)}（需与发信平台控制台一致）
              </p>
            </div>
          </div>

          {outboundChannel === 'aws_ses_daily' ? (
            <div className="space-y-2 rounded-control border border-border bg-surface-subtle/60 p-4">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <KeyRound className="h-3.5 w-3.5" strokeWidth={1.6} />
                <span>AWS SES Easy DKIM Token（3 个 32 位小写字母数字，可先留空稍后填写）</span>
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                请先在 AWS SES 对应区域创建 Domain Identity（Easy DKIM）并复制签发的 3 条 CNAME token；支持直接粘贴完整 CNAME 主机名或目标值，系统会自动提取 32 位 token。请勿填写 <code className="font-mono">s1</code> 等占位符。
              </p>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {([0, 1, 2] as const).map((idx) => (
                  <Input
                    key={idx}
                    value={sesDkimTokens[idx]}
                    onChange={(e) => updateSesToken(idx, e.target.value)}
                    placeholder={`Easy DKIM Token ${idx + 1}（32位）`}
                    className="font-mono text-xs"
                  />
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">Resend DKIM Selector</label>
              <Input
                value={resendDkimSelector}
                onChange={(e) => setResendDkimSelector(e.target.value)}
                placeholder="resend"
              />
            </div>
          )}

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
              请将下列 MX / SPF / DKIM / DMARC / Custom MAIL FROM 记录添加至 Cloudflare DNS（全部保持灰云 DNS Only），随后点击「一键实时巡检」。
            </p>
          </div>

          {createdDomain.outboundChannel === 'aws_ses_daily' && (
            <form
              onSubmit={handleSaveStep2Tokens}
              className="space-y-3 rounded-control border border-border bg-surface-subtle/60 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-foreground">
                  AWS SES（{createdDomain.sesRegion ?? 'us-east-1'}）Easy DKIM Token 配置
                </div>
                <Button type="submit" variant="secondary" size="sm" disabled={savingTokens}>
                  <Save className="h-3 w-3" strokeWidth={1.6} />
                  <span>{savingTokens ? '保存中...' : '保存 Easy DKIM Token'}</span>
                </Button>
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                在 AWS SES（{createdDomain.sesRegion ?? 'us-east-1'}）控制台为 <code className="font-mono">{createdDomain.name}</code> 创建 Domain Identity（Easy DKIM）后，将签发的 3 个 32 位 token 粘贴至下方并保存，下表将自动生成 3 条准确的 CNAME 记录。
              </p>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {([0, 1, 2] as const).map((idx) => (
                  <Input
                    key={idx}
                    value={sesDkimTokens[idx]}
                    onChange={(e) => updateSesToken(idx, e.target.value)}
                    placeholder={`Easy DKIM Token ${idx + 1}（32位）`}
                    className="font-mono text-xs"
                  />
                ))}
              </div>
            </form>
          )}

          <DnsChecklist
            domainName={createdDomain.name}
            dnsHealth={createdDomain.dnsHealth}
            sendingEnabled={createdDomain.sendingEnabled}
            records={createdDomain.records}
            lastCheckedAt={createdDomain.lastCheckedAt}
            checking={checkingDns}
            enablingSending={enablingSending}
            onRecheck={handleRecheckDns}
            onEnableSending={handleEnableSending}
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
      {step === 3 && createdDomain && step3LockSummary && (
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

          {createdDomain.dnsHealth === 'green' && createdDomain.sendingEnabled ? (
            <div className="flex items-center gap-2 rounded-control bg-status-success-bg px-3.5 py-2.5 text-xs text-status-success-fg">
              <CheckCircle2 className="h-4 w-4 shrink-0" strokeWidth={1.7} />
              <span>DNS 全部 5 项已绿灯通过，该域名已自动解锁日常发信能力。</span>
            </div>
          ) : createdDomain.dnsHealth === 'yellow' && createdDomain.sendingEnabled ? (
            <div className="flex items-center gap-2 rounded-control bg-status-warning-bg px-3.5 py-2.5 text-xs text-status-warning-fg">
              <Sparkles className="h-4 w-4 shrink-0" strokeWidth={1.7} />
              <span>
                DNS 必需项（MX / SPF / DKIM）已通过，该域名已解锁发信；当前为黄灯，建议稍后在域名详情页补全推荐项
                {step3LockSummary.recommendedIssueLabels.length > 0
                  ? `（${step3LockSummary.recommendedIssueLabels.join('、')}）`
                  : ''}
                。
              </span>
            </div>
          ) : step3LockSummary.lockedBySwitch ? (
            <div className="flex items-center gap-2 rounded-control bg-status-warning-bg px-3.5 py-2.5 text-xs text-status-warning-fg">
              <Sparkles className="h-4 w-4 shrink-0" strokeWidth={1.7} />
              <span>
                DNS 必需项已通过，但该域名的发信开关当前关闭；创建邮箱后请前往域名详情页手动开启发信。
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-control bg-status-danger-bg px-3.5 py-2.5 text-xs text-status-danger-fg">
              <Sparkles className="h-4 w-4 shrink-0" strokeWidth={1.7} />
              <span>
                当前域名 DNS 必需项尚未通过（
                {step3LockSummary.failedRequiredLabels.join('、') || 'MX / SPF / DKIM'}
                ），发信已锁定；您可以先预建账号，待 DNS 生效后在域名详情页复检自动解锁发信。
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
              邮箱初始密码（至少 10 位，纯半角 ASCII）*
            </label>
            <Input
              type="password"
              required
              minLength={10}
              value={mbxPassword}
              onChange={(e) => setMbxPassword(e.target.value)}
              placeholder="输入纯 ASCII 强密码（仅安全提交给 Stalwart）"
            />
            <PasswordAsciiWarning password={mbxPassword} />
          </div>

          <div className="flex justify-between pt-2">
            <Link href={`/admin/domains/${createdDomain.id}`}>
              <Button variant="secondary">跳过，前往域名详情</Button>
            </Link>
            <Button
              type="submit"
              variant="primary"
              disabled={creatingMbx || mbxPasswordCheck.hasNonAscii}
            >
              {creatingMbx ? '正在创建并同步白名单...' : '创建邮箱并完成'}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
