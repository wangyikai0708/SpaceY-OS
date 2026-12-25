'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, Save } from 'lucide-react';
import { DnsChecklist, DnsHealthBadge } from '@/components/admin/dns-checklist';
import { Button } from '@/components/ui/button';
import { DomainBadge } from '@/components/ui/domain-badge';
import { Input, Textarea } from '@/components/ui/input';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { DomainItem, OutboundChannel } from '@/lib/contracts';
import { DOMAIN_COLOR_PRESETS } from '@/lib/utils';

export default function DomainDetailPage() {
  const params = useParams<{ domainId: string }>();
  const domainId = params.domainId;

  const [domain, setDomain] = useState<DomainItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<'dns' | 'branding' | 'channel'>('dns');
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Editable fields
  const [brandName, setBrandName] = useState('');
  const [badgeColor, setBadgeColor] = useState('violet');
  const [notes, setNotes] = useState('');
  const [defaultQuotaGb, setDefaultQuotaGb] = useState('2');
  const [defaultSignatureHtml, setDefaultSignatureHtml] = useState('');
  const [outboundChannel, setOutboundChannel] = useState<OutboundChannel>('aws_ses_daily');
  const [dkimSelector, setDkimSelector] = useState('s1');
  const [mailFromSubdomain, setMailFromSubdomain] = useState('mail');
  const [sendingEnabled, setSendingEnabled] = useState(false);

  const hydrate = (d: DomainItem) => {
    setDomain(d);
    setBrandName(d.brandName);
    setBadgeColor(d.badgeColor);
    setNotes(d.notes ?? '');
    setDefaultQuotaGb(d.defaultQuotaBytes === 0 ? '0' : String(Math.round(d.defaultQuotaBytes / 1024 ** 3)));
    setDefaultSignatureHtml(d.defaultSignatureHtml ?? '');
    setOutboundChannel(d.outboundChannel);
    setDkimSelector(d.dkimSelector);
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

  const handleRecheck = async () => {
    setChecking(true);
    setFeedback(null);
    try {
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${domainId}/check-dns`, {
        method: 'POST',
      });
      hydrate(res.data);
      setFeedback({ type: 'ok', text: `实时 DNS 巡检完成，当前健康状态：${res.data.dnsHealth.toUpperCase()}` });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : 'DNS 巡检失败',
      });
    } finally {
      setChecking(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const gb = Math.max(0, Number(defaultQuotaGb) || 0);
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${domainId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          brandName,
          badgeColor,
          notes,
          defaultQuotaBytes: gb === 0 ? 0 : Math.round(gb * 1024 * 1024 * 1024),
          defaultSignatureHtml,
          outboundChannel,
          dkimSelector,
          mailFromSubdomain,
          sendingEnabled,
        }),
      });
      hydrate(res.data);
      setFeedback({ type: 'ok', text: '域名配置已保存生效' });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '保存域名配置失败',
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
        <DnsChecklist
          domainName={domain.name}
          dnsHealth={domain.dnsHealth}
          records={domain.records}
          lastCheckedAt={domain.lastCheckedAt}
          checking={checking}
          onRecheck={handleRecheck}
        />
      )}

      {tab === 'branding' && (
        <form onSubmit={handleSave} className="surface-card max-w-2xl space-y-4 p-6">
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
        <form onSubmit={handleSave} className="surface-card max-w-2xl space-y-4 p-6">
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

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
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
                  ? '红灯状态下强制锁定关闭，请先通过 MX / SPF / DKIM 巡检'
                  : '关闭后 T7 客户端将禁止选择该域名下邮箱作为发件人'}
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
