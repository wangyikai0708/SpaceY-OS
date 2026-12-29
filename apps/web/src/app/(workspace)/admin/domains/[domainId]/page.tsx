'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, KeyRound, Save } from 'lucide-react';
import { DnsChecklist, DnsHealthBadge } from '@/components/admin/dns-checklist';
import { Button } from '@/components/ui/button';
import { DomainBadge } from '@/components/ui/domain-badge';
import { Input, Textarea } from '@/components/ui/input';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { DomainItem, OutboundChannel } from '@/lib/contracts';
import {
  getDefaultMailFromSubdomain,
  normalizeDkimTokenInput,
  summarizeDomainDnsLockState,
} from '@/lib/domain-dkim';
import { DOMAIN_COLOR_PRESETS } from '@/lib/utils';

function padThreeTokens(tokens: string[]): [string, string, string] {
  return [tokens[0] ?? '', tokens[1] ?? '', tokens[2] ?? ''];
}

export default function DomainDetailPage() {
  const params = useParams<{ domainId: string }>();
  const domainId = params.domainId;

  const [domain, setDomain] = useState<DomainItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [enablingSending, setEnablingSending] = useState(false);
  const [tab, setTab] = useState<'dns' | 'branding' | 'channel'>('dns');
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Editable fields
  const [brandName, setBrandName] = useState('');
  const [badgeColor, setBadgeColor] = useState('violet');
  const [notes, setNotes] = useState('');
  const [defaultQuotaGb, setDefaultQuotaGb] = useState('2');
  const [defaultSignatureHtml, setDefaultSignatureHtml] = useState('');
  const [outboundChannel, setOutboundChannel] = useState<OutboundChannel>('aws_ses_daily');
  const [sesDkimTokens, setSesDkimTokens] = useState<[string, string, string]>(['', '', '']);
  const [resendDkimSelector, setResendDkimSelector] = useState('resend');
  const [mailFromSubdomain, setMailFromSubdomain] = useState('bounce');
  const [sendingEnabled, setSendingEnabled] = useState(false);

  const hydrate = (d: DomainItem) => {
    setDomain(d);
    setBrandName(d.brandName);
    setBadgeColor(d.badgeColor);
    setNotes(d.notes ?? '');
    setDefaultQuotaGb(d.defaultQuotaBytes === 0 ? '0' : String(Math.round(d.defaultQuotaBytes / 1024 ** 3)));
    setDefaultSignatureHtml(d.defaultSignatureHtml ?? '');
    setOutboundChannel(d.outboundChannel);
    const tokens = Array.isArray(d.dkimSelectors) ? d.dkimSelectors : d.dkimSelector ? [d.dkimSelector] : [];
    setSesDkimTokens(padThreeTokens(tokens));
    setResendDkimSelector(tokens[0] || 'resend');
    setMailFromSubdomain(d.mailFromSubdomain);
    setSendingEnabled(d.sendingEnabled);
  };

  const loadDomain = useCallback(async () => {
    setLoading(true);
    try {
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${domainId}`);
      hydrate(res.data);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '加载域名详情失败',
      });
    } finally {
      setLoading(false);
    }
  }, [domainId]);

  useEffect(() => {
    void loadDomain();
  }, [loadDomain]);

  const updateSesToken = (index: 0 | 1 | 2, value: string) => {
    setSesDkimTokens((prev) => {
      const next: [string, string, string] = [...prev];
      next[index] = value;
      return next;
    });
  };

  const handleRecheck = async () => {
    setChecking(true);
    setFeedback(null);
    try {
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${domainId}/check-dns`, {
        method: 'POST',
      });
      hydrate(res.data);
      const lock = summarizeDomainDnsLockState(res.data);
      if (res.data.dnsHealth === 'green' && res.data.sendingEnabled) {
        setFeedback({ type: 'ok', text: '实时 DNS 巡检完成：全部 5 项绿灯通过，发信已启用。' });
      } else if (res.data.dnsHealth === 'yellow' && res.data.sendingEnabled) {
        setFeedback({
          type: 'ok',
          text: `实时 DNS 巡检完成：必需项（MX / SPF / DKIM）已通过，发信已启用${
            lock.recommendedIssueLabels.length > 0
              ? `；建议补全推荐项：${lock.recommendedIssueLabels.join('、')}`
              : ''
          }。`,
        });
      } else if (lock.lockedBySwitch) {
        setFeedback({
          type: 'ok',
          text: '实时 DNS 巡检完成：必需项已通过，当前发信开关为手动关闭状态，可点击上方「立即开启发信」。',
        });
      } else {
        setFeedback({
          type: 'err',
          text: `实时 DNS 巡检完成：仍为红灯（未通过必需项：${lock.failedRequiredLabels.join('、') || 'MX / SPF / DKIM'}），发信已锁定。`,
        });
      }
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : 'DNS 巡检失败',
      });
    } finally {
      setChecking(false);
    }
  };

  const handleEnableSending = async () => {
    setEnablingSending(true);
    setFeedback(null);
    try {
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${domainId}`, {
        method: 'PATCH',
        body: JSON.stringify({ sendingEnabled: true }),
      });
      hydrate(res.data);
      setFeedback({ type: 'ok', text: '已开启该域名外发邮件功能。' });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '开启发信失败',
      });
    } finally {
      setEnablingSending(false);
    }
  };

  const handleSaveBranding = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${domainId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          brandName,
          badgeColor,
          notes,
          defaultSignatureHtml,
        }),
      });
      hydrate(res.data);
      setFeedback({ type: 'ok', text: '域名品牌与签名配置已保存生效' });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '保存品牌配置失败',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const gb = Math.max(0, Number(defaultQuotaGb) || 0);
      const dkimSelectors =
        outboundChannel === 'aws_ses_daily'
          ? sesDkimTokens.map((t) => normalizeDkimTokenInput(t)).filter(Boolean)
          : [normalizeDkimTokenInput(resendDkimSelector) || 'resend'];
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${domainId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          defaultQuotaBytes: gb === 0 ? 0 : Math.round(gb * 1024 * 1024 * 1024),
          outboundChannel,
          dkimSelectors,
          mailFromSubdomain:
            mailFromSubdomain.trim() || getDefaultMailFromSubdomain(outboundChannel),
          sendingEnabled,
        }),
      });
      hydrate(res.data);
      setFeedback({
        type: 'ok',
        text: '通道、DKIM 与配额配置已保存；如修改了 DKIM 或 MAIL FROM，请前往「DNS 绿灯巡检」执行一次实时复检。',
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '保存通道配置失败',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleQuickSaveDkimTokens = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const dkimSelectors = sesDkimTokens.map((t) => normalizeDkimTokenInput(t)).filter(Boolean);
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${domainId}`, {
        method: 'PATCH',
        body: JSON.stringify({ dkimSelectors }),
      });
      hydrate(res.data);
      setFeedback({
        type: 'ok',
        text: `已保存 ${res.data.dkimSelectors.length} 个 Easy DKIM token，请确认 Cloudflare 已添加对应灰云 CNAME 后点击「一键实时巡检」。`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '保存 Easy DKIM token 失败',
      });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div className="p-8 text-center text-xs text-muted-foreground">正在加载域名详情...</div>;
  }

  if (!domain) {
    return (
      <div className="p-8 text-center text-xs text-status-danger-fg">
        {feedback?.text ?? '未找到指定域名'}
      </div>
    );
  }

  const dkimRecord = domain.records.find((r) => r.key === 'dkim');
  const showQuickDkimEditor =
    domain.outboundChannel === 'aws_ses_daily' &&
    (domain.dkimSelectors.length < 3 || dkimRecord?.status !== 'pass');

  return (
    <div className="space-y-5 p-5 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1.5">
          <Link
            href="/admin/domains"
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>返回域名列表</span>
          </Link>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-lg font-bold tracking-tight text-foreground">{domain.brandName}</h1>
            <DomainBadge domainName={domain.name} badgeColor={domain.badgeColor} />
            <DnsHealthBadge health={domain.dnsHealth} />
          </div>
        </div>

        <Link href={`/admin/mailboxes?domainId=${domain.id}`}>
          <Button variant="secondary" size="sm">
            管理该域名下邮箱（{domain.mailboxCount}）
          </Button>
        </Link>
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

      {/* Tabs */}
      <div className="flex flex-wrap gap-1.5">
        {(
          [
            { key: 'dns', label: 'DNS 绿灯巡检' },
            { key: 'branding', label: '品牌圆点色与默认签名' },
            { key: 'channel', label: '发信通道与默认配额' },
          ] as const
        ).map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => setTab(item.key)}
            className={`rounded-pill px-4 py-1.5 text-xs font-medium transition-all ${
              tab === item.key
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'border border-border bg-background text-foreground/80 hover:bg-surface-subtle'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'dns' && (
        <div className="space-y-4">
          {showQuickDkimEditor && (
            <form
              onSubmit={handleQuickSaveDkimTokens}
              className="surface-card space-y-3 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <KeyRound className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>
                    AWS SES（{domain.sesRegion ?? 'us-east-1'}）Easy DKIM Token 配置（当前已填{' '}
                    {domain.dkimSelectors.length}/3）
                  </span>
                </div>
                <Button type="submit" variant="secondary" size="sm" disabled={saving}>
                  <Save className="h-3 w-3" strokeWidth={1.6} />
                  <span>{saving ? '保存中...' : '保存 Easy DKIM Token'}</span>
                </Button>
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                请先在 AWS SES（{domain.sesRegion ?? 'us-east-1'}）控制台为{' '}
                <code className="font-mono">{domain.name}</code> 创建 Domain Identity（Easy DKIM），复制签发的 3 个 32 位小写字母数字 token 粘贴至下方（支持直接粘贴完整 CNAME 主机名/目标，请勿填写 <code className="font-mono">s1</code> 等占位符）。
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
            domainName={domain.name}
            dnsHealth={domain.dnsHealth}
            sendingEnabled={domain.sendingEnabled}
            records={domain.records}
            lastCheckedAt={domain.lastCheckedAt}
            checking={checking}
            enablingSending={enablingSending}
            onRecheck={handleRecheck}
            onEnableSending={handleEnableSending}
          />
        </div>
      )}

      {tab === 'branding' && (
        <form onSubmit={handleSaveBranding} className="surface-card max-w-2xl space-y-4 p-6">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">品牌显示名称</label>
            <Input value={brandName} onChange={(e) => setBrandName(e.target.value)} required />
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-foreground">品牌圆点色</label>
            <div className="flex flex-wrap gap-2">
              {DOMAIN_COLOR_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  onClick={() => setBadgeColor(preset.key)}
                  className={`inline-flex items-center gap-2 rounded-pill border px-3 py-1.5 text-xs font-medium ${
                    badgeColor === preset.key
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border bg-surface-subtle text-foreground/80 hover:bg-background'
                  }`}
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full"
                    style={{ backgroundColor: preset.dotHex }}
                  />
                  <span>{preset.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">备注</label>
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">
              域名默认发件签名（HTML/纯文本，T7 写信自动代入）
            </label>
            <Textarea
              value={defaultSignatureHtml}
              onChange={(e) => setDefaultSignatureHtml(e.target.value)}
              placeholder="例如：Best regards,<br/>Brand A Team"
            />
          </div>

          <Button type="submit" variant="primary" disabled={saving}>
            <Save className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>{saving ? '保存中...' : '保存品牌配置'}</span>
          </Button>
        </form>
      )}

      {tab === 'channel' && (
        <form onSubmit={handleSaveChannel} className="surface-card max-w-2xl space-y-4 p-6">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">出站中继通道</label>
              <select
                value={outboundChannel}
                onChange={(e) => setOutboundChannel(e.target.value as OutboundChannel)}
                className="flex h-10 w-full rounded-control border border-border bg-background px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
              >
                <option value="aws_ses_daily">AWS SES 日常通道</option>
                <option value="resend_mvp">Resend MVP 通道</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">
                默认邮箱配额（GB，0 表示不限）
              </label>
              <Input
                type="number"
                min={0}
                step={1}
                value={defaultQuotaGb}
                onChange={(e) => setDefaultQuotaGb(e.target.value)}
              />
            </div>
          </div>

          {outboundChannel === 'aws_ses_daily' ? (
            <div className="space-y-2 rounded-control border border-border bg-surface-subtle/60 p-4">
              <label className="block text-xs font-semibold text-foreground">
                AWS SES Easy DKIM Tokens（区域：{domain.sesRegion ?? 'us-east-1'}，推荐填满 3 个 32 位 token）
              </label>
              <p className="text-[11px] text-muted-foreground">
                兼容存量仅保存 1 个真实 token 的域名；请勿填写 <code className="font-mono">s1</code> 等占位符。支持直接粘贴完整 CNAME 主机名或目标值。
              </p>
              <div className="space-y-2">
                {([0, 1, 2] as const).map((idx) => (
                  <Input
                    key={idx}
                    value={sesDkimTokens[idx]}
                    onChange={(e) => updateSesToken(idx, e.target.value)}
                    placeholder={`Easy DKIM Token ${idx + 1}（32 位小写字母数字）`}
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

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">
              Custom MAIL FROM 子域前缀（期望 MX：feedback-smtp.{domain.sesRegion ?? 'us-east-1'}.amazonses.com）
            </label>
            <Input
              value={mailFromSubdomain}
              onChange={(e) => setMailFromSubdomain(e.target.value)}
            />
          </div>

          <label className="flex items-center gap-2.5 rounded-control border border-border bg-surface-subtle p-3.5 text-xs">
            <input
              type="checkbox"
              checked={sendingEnabled}
              disabled={domain.dnsHealth === 'red'}
              onChange={(e) => setSendingEnabled(e.target.checked)}
              className="h-4 w-4 rounded"
            />
            <div>
              <div className="font-medium text-foreground">启用该域名外发邮件</div>
              <div className="text-[11px] text-muted-foreground">
                {domain.dnsHealth === 'red'
                  ? '红灯状态下强制锁定关闭，请先通过 MX / SPF / DKIM 必需项巡检'
                  : domain.dnsHealth === 'yellow'
                    ? '当前为黄灯（必需项已通过，允许开启发信）；关闭后 Webmail 将禁止使用该域名发信'
                    : '当前为绿灯；关闭后 Webmail 将禁止使用该域名发信'}
              </div>
            </div>
          </label>

          <Button type="submit" variant="primary" disabled={saving}>
            <Save className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>{saving ? '保存中...' : '保存通道与配额配置'}</span>
          </Button>
        </form>
      )}
    </div>
  );
}
