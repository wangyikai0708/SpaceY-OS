'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, Globe, Plus, RefreshCw, Search } from 'lucide-react';
import { DnsHealthBadge } from '@/components/admin/dns-checklist';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DomainBadge } from '@/components/ui/domain-badge';
import { Input } from '@/components/ui/input';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { DomainItem } from '@/lib/contracts';
import { formatBytes, formatDateTime } from '@/lib/utils';

interface DomainListPayload {
  items: DomainItem[];
  summary: {
    total: number;
    green: number;
    yellow: number;
    red: number;
    totalMailboxes: number;
  };
}

export default function AdminDomainsPage() {
  const [domains, setDomains] = useState<DomainItem[]>([]);
  const [statusFilter, setStatusFilter] = useState<'all' | 'ready' | 'pending' | 'error'>('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [batchChecking, setBatchChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDomains = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (statusFilter !== 'all') qs.set('status', statusFilter);
      if (search.trim()) qs.set('q', search.trim());
      const res = await bffRequest<DomainListPayload>(`/api/admin/domains?${qs.toString()}`);
      setDomains(res.data.items);
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '加载域名列表失败');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, search]);

  useEffect(() => {
    void loadDomains();
  }, [loadDomains]);

  const handleCheckOne = async (domainId: string) => {
    setCheckingId(domainId);
    setError(null);
    try {
      const res = await bffRequest<DomainItem>(`/api/admin/domains/${domainId}/check-dns`, {
        method: 'POST',
      });
      setDomains((prev) => prev.map((d) => (d.id === domainId ? res.data : d)));
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : 'DNS 巡检失败');
    } finally {
      setCheckingId(null);
    }
  };

  const handleBatchRecheck = async () => {
    setBatchChecking(true);
    setError(null);
    try {
      for (const dom of domains) {
        const res = await bffRequest<DomainItem>(`/api/admin/domains/${dom.id}/check-dns`, {
          method: 'POST',
        });
        setDomains((prev) => prev.map((d) => (d.id === dom.id ? res.data : d)));
      }
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '批量复检部分失败');
    } finally {
      setBatchChecking(false);
    }
  };

  return (
    <div className="space-y-5 p-5 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-foreground">多域名与 DNS 绿灯巡检</h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            管理自有域名品牌圆点色、默认配额与发信通道，实时校验 MX / SPF / DKIM / DMARC / Custom MAIL FROM
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={handleBatchRecheck}
            disabled={batchChecking || domains.length === 0}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${batchChecking ? 'animate-spin' : ''}`} strokeWidth={1.5} />
            <span>{batchChecking ? '全部复检中...' : '全部复检'}</span>
          </Button>
          <Link href="/admin/domains/new">
            <Button variant="primary" size="sm">
              <Plus className="h-3.5 w-3.5" strokeWidth={1.7} />
              <span>添加域名</span>
            </Button>
          </Link>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { key: 'all', label: '全部域名' },
              { key: 'ready', label: '绿灯就绪' },
              { key: 'pending', label: '黄灯待完善' },
              { key: 'error', label: '红灯缺失' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setStatusFilter(tab.key)}
              className={`rounded-pill px-3.5 py-1.5 text-xs font-medium transition-all ${
                statusFilter === tab.key
                  ? 'bg-primary text-primary-foreground shadow-sm'
                  : 'border border-border bg-background text-foreground/80 hover:bg-surface-subtle'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            strokeWidth={1.5}
          />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索域名或品牌名..."
            className="h-9 rounded-pill pl-8 text-xs"
          />
        </div>
      </div>

      {error && (
        <div className="rounded-card border border-status-danger-fg/20 bg-status-danger-bg px-4 py-3 text-xs text-status-danger-fg">
          {error}
        </div>
      )}

      {/* Domain Table */}
      <div className="surface-card overflow-x-auto">
        {loading ? (
          <div className="p-10 text-center text-xs text-muted-foreground">正在加载域名列表...</div>
        ) : domains.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 p-12 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-surface-subtle text-muted-foreground">
              <Globe className="h-5 w-5" strokeWidth={1.5} />
            </div>
            <div className="text-sm font-semibold text-foreground">暂无符合条件的域名</div>
            <p className="text-xs text-muted-foreground">
              点击右上角「添加域名」通过 3 步防呆向导完成 DNS 配置与绿灯巡检。
            </p>
            <Link href="/admin/domains/new">
              <Button variant="primary" size="sm">
                <Plus className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span>新增首个域名</span>
              </Button>
            </Link>
          </div>
        ) : (
          <table className="w-full min-w-[780px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-surface-subtle text-[11px] font-semibold text-muted-foreground">
                <th className="px-4 py-3">域名 / 品牌标识</th>
                <th className="px-3 py-3">DNS 健康度</th>
                <th className="px-3 py-3">邮箱数 / 默认配额</th>
                <th className="px-3 py-3">发信通道</th>
                <th className="px-3 py-3">发信状态</th>
                <th className="px-3 py-3">最近巡检</th>
                <th className="px-4 py-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {domains.map((dom) => {
                const passCount = dom.records.filter((r) => r.status === 'pass').length;
                return (
                  <tr
                    key={dom.id}
                    className="border-b border-border last:border-b-0 transition-colors hover:bg-surface-subtle/40"
                  >
                    <td className="px-4 py-3.5">
                      <DomainBadge domainName={dom.name} badgeColor={dom.badgeColor} />
                      <div className="mt-1 text-[11px] text-muted-foreground">
                        {dom.brandName}
                        {dom.notes ? ` · ${dom.notes}` : ''}
                      </div>
                    </td>
                    <td className="px-3 py-3.5">
                      <div className="flex flex-col items-start gap-1">
                        <DnsHealthBadge health={dom.dnsHealth} />
                        <span className="tabular-nums-strict text-[11px] text-muted-foreground">
                          {passCount}/{dom.records.length} 项通过
                        </span>
                      </div>
                    </td>
                    <td className="px-3 py-3.5">
                      <div className="tabular-nums-strict font-medium text-foreground">
                        {dom.mailboxCount} 个账号
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        默认 {formatBytes(dom.defaultQuotaBytes)}
                      </div>
                    </td>
                    <td className="px-3 py-3.5">
                      <Badge variant="neutral">
                        {dom.outboundChannel === 'aws_ses_daily' ? 'AWS SES 日常' : 'Resend MVP'}
                      </Badge>
                    </td>
                    <td className="px-3 py-3.5">
                      {dom.sendingEnabled ? (
                        <Badge variant="success">已启用发信</Badge>
                      ) : dom.dnsHealth === 'red' ? (
                        <Badge variant="danger">已锁定（DNS 必需项未通）</Badge>
                      ) : (
                        <Badge variant="warning">发信开关已关闭</Badge>
                      )}
                    </td>
                    <td className="px-3 py-3.5 text-[11px] text-muted-foreground">
                      {formatDateTime(dom.lastCheckedAt)}
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => handleCheckOne(dom.id)}
                          disabled={checkingId === dom.id}
                        >
                          <RefreshCw
                            className={`h-3 w-3 ${checkingId === dom.id ? 'animate-spin' : ''}`}
                            strokeWidth={1.6}
                          />
                          <span>复检</span>
                        </Button>
                        <Link href={`/admin/domains/${dom.id}`}>
                          <Button variant="secondary" size="sm">
                            <span>详情</span>
                            <ArrowRight className="h-3 w-3" strokeWidth={1.6} />
                          </Button>
                        </Link>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
