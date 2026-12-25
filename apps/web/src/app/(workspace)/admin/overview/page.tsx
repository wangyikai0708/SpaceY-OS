'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Globe,
  HardDrive,
  Play,
  RefreshCw,
  Server,
  ShieldAlert,
  Users,
} from 'lucide-react';
import { DnsHealthBadge } from '@/components/admin/dns-checklist';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DomainBadge } from '@/components/ui/domain-badge';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { DomainItem, SpoolerOverview } from '@/lib/contracts';
import { formatBytes, formatDuration } from '@/lib/utils';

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

export default function AdminOverviewPage() {
  const [domainsData, setDomainsData] = useState<DomainListPayload | null>(null);
  const [spooler, setSpooler] = useState<SpoolerOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [reconciling, setReconciling] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [domRes, spRes] = await Promise.all([
        bffRequest<DomainListPayload>('/api/admin/domains'),
        bffRequest<SpoolerOverview>('/api/admin/spooler/overview'),
      ]);
      setDomainsData(domRes.data);
      setSpooler(spRes.data);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '加载系统总览数据失败',
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleReconcile = async () => {
    setReconciling(true);
    setFeedback(null);
    try {
      const res = await bffRequest<{
        syncedMailboxes: number;
        syncedAddresses: number;
        whitelistVersion: number;
      }>('/api/admin/spooler/reconcile', { method: 'POST' });
      setFeedback({
        type: 'ok',
        text: `全量白名单对账成功：已同步 ${res.data.syncedMailboxes} 个邮箱（${res.data.syncedAddresses} 条地址），Spooler 版本 v${res.data.whitelistVersion}`,
      });
      await loadAll();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '全量对账失败',
      });
    } finally {
      setReconciling(false);
    }
  };

  const handleFlushQueue = async () => {
    setFlushing(true);
    setFeedback(null);
    try {
      const res = await bffRequest<{ expedited: number }>('/api/admin/spooler/flush', {
        method: 'POST',
      });
      setFeedback({
        type: 'ok',
        text: `已触发 Edge Spooler 队列唤醒，提前调度 ${res.data.expedited} 封重试邮件`,
      });
      await loadAll();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '唤醒队列失败',
      });
    } finally {
      setFlushing(false);
    }
  };

  const summary = domainsData?.summary;

  return (
    <div className="space-y-5 p-5 lg:p-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-foreground">系统总览与队列健康</h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            实时监控多域名 DNS 绿灯状态、树莓派 Stalwart 核心引擎与 VPS Edge Spooler 持久缓冲队列
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={loadAll} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.5} />
            <span>刷新状态</span>
          </Button>
          <Button variant="primary" size="sm" onClick={handleReconcile} disabled={reconciling}>
            <RefreshCw className={`h-3.5 w-3.5 ${reconciling ? 'animate-spin' : ''}`} strokeWidth={1.5} />
            <span>{reconciling ? '对账中...' : '全量同步边缘白名单'}</span>
          </Button>
        </div>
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

      {/* Top KPI Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="surface-card p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>托管域名总数</span>
            <Globe className="h-4 w-4" strokeWidth={1.5} />
          </div>
          <div className="tabular-nums-strict mt-2 text-2xl font-bold text-foreground">
            {summary?.total ?? '—'}
          </div>
          <div className="mt-2 flex items-center gap-2 text-[11px]">
            <span className="text-status-success-fg">绿 {summary?.green ?? 0}</span>
            <span className="text-status-warning-fg">黄 {summary?.yellow ?? 0}</span>
            <span className="text-status-danger-fg">红 {summary?.red ?? 0}</span>
          </div>
        </div>

        <div className="surface-card p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>多域名邮箱总数</span>
            <Users className="h-4 w-4" strokeWidth={1.5} />
          </div>
          <div className="tabular-nums-strict mt-2 text-2xl font-bold text-foreground">
            {summary?.totalMailboxes ?? '—'}
          </div>
          <div className="mt-2 text-[11px] text-muted-foreground">
            待同步白名单：
            <span className="font-semibold text-foreground">
              {(spooler?.pendingSyncMailboxes ?? 0) + (spooler?.failedSyncMailboxes ?? 0)}
            </span>{' '}
            个
          </div>
        </div>

        <div className="surface-card p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>树莓派 Stalwart 核心</span>
            <Server className="h-4 w-4" strokeWidth={1.5} />
          </div>
          <div className="mt-2 flex items-center gap-2">
            {spooler?.stalwartHealthy ? (
              <Badge variant="success">
                <CheckCircle2 className="h-3 w-3" strokeWidth={1.7} />
                <span>运行正常</span>
              </Badge>
            ) : (
              <Badge variant="danger">
                <ShieldAlert className="h-3 w-3" strokeWidth={1.7} />
                <span>未连通 / 异常</span>
              </Badge>
            )}
          </div>
          <div className="mt-2 text-[11px] text-muted-foreground">
            内部 REST/JMAP（经 BFF 服务端转发）
          </div>
        </div>

        <div className="surface-card p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>VPS Edge Spooler 队列</span>
            <Activity className="h-4 w-4" strokeWidth={1.5} />
          </div>
          <div className="mt-2 flex items-center gap-2">
            {spooler?.reachable ? (
              spooler.stats?.backlogAlertActive ? (
                <Badge variant="warning">
                  <AlertTriangle className="h-3 w-3" strokeWidth={1.7} />
                  <span>积压告警触发</span>
                </Badge>
              ) : (
                <Badge variant="success">
                  <CheckCircle2 className="h-3 w-3" strokeWidth={1.7} />
                  <span>隧道健康 · v{spooler.whitelistVersion ?? 0}</span>
                </Badge>
              )
            ) : (
              <Badge variant="warning">
                <AlertTriangle className="h-3 w-3" strokeWidth={1.7} />
                <span>暂不可达</span>
              </Badge>
            )}
          </div>
          <div className="mt-2 text-[11px] text-muted-foreground">
            白名单条目：{spooler?.whitelistCount ?? '—'} 条
          </div>
        </div>
      </div>

      {/* Edge Spooler Detailed Health Panel */}
      <section className="surface-card p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              VPS Edge Spooler 入站缓冲队列（WireGuard 10.8.0.1:8086）
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              读取 /api/v1/queue/stats，保障家庭宽带断网最长 72 小时零丢信
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={handleFlushQueue}
              disabled={flushing || !spooler?.reachable}
            >
              <Play className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>{flushing ? '唤醒中...' : '立即重投积压队列'}</span>
            </Button>
          </div>
        </div>

        {spooler?.reachable && spooler.stats ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {[
              { label: '待投递 (pending)', value: spooler.stats.pendingCount },
              { label: '退避重试 (retry)', value: spooler.stats.retryCount },
              { label: '投递中 (delivering)', value: spooler.stats.deliveringCount },
              { label: '死信队列 (dead)', value: spooler.stats.deadCount },
              { label: '累计已投递', value: spooler.stats.deliveredTotal },
              {
                label: '最老积压时长',
                value: formatDuration(spooler.stats.oldestPendingAgeSeconds),
              },
            ].map((item) => (
              <div key={item.label} className="rounded-control bg-surface-subtle p-3">
                <div className="text-[11px] text-muted-foreground">{item.label}</div>
                <div className="tabular-nums-strict mt-1 text-lg font-bold text-foreground">
                  {item.value}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded-control border border-status-warning-fg/20 bg-status-warning-bg px-4 py-3 text-xs text-status-warning-fg">
            当前无法读取 VPS Edge Spooler 状态：{spooler?.error ?? '请检查 WireGuard 隧道与 EDGE_SPOOLER_ADMIN_URL / TOKEN 配置'}
          </div>
        )}

        {spooler?.reachable && spooler.stats && (
          <div className="mt-3 flex flex-wrap items-center gap-4 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <HardDrive className="h-3.5 w-3.5" strokeWidth={1.5} />
              Spooler RSS 内存：{formatBytes(spooler.stats.memoryRssBytes)}
            </span>
            <span>运行时长：{formatDuration(spooler.stats.uptimeSeconds)}</span>
            <span>告警阈值：{formatDuration(spooler.stats.backlogThresholdSeconds)}</span>
          </div>
        )}
      </section>

      {/* Quick Domains Health Overview */}
      <section className="surface-card p-5">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">域名健康快照</h2>
          <div className="flex items-center gap-2">
            <Link href="/admin/domains/new">
              <Button variant="primary" size="sm">
                + 添加域名
              </Button>
            </Link>
            <Link href="/admin/domains">
              <Button variant="secondary" size="sm">
                查看全部
              </Button>
            </Link>
          </div>
        </div>

        {!domainsData || domainsData.items.length === 0 ? (
          <div className="rounded-control bg-surface-subtle p-6 text-center text-xs text-muted-foreground">
            暂无托管域名，点击「+ 添加域名」开始配置您的第一个自有域名。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
            {domainsData.items.slice(0, 6).map((dom) => (
              <Link
                key={dom.id}
                href={`/admin/domains/${dom.id}`}
                className="flex items-center justify-between gap-2 rounded-card border border-border bg-surface-subtle/50 p-3.5 transition-all hover:border-border-strong hover:bg-background hover:shadow-card"
              >
                <div className="min-w-0 space-y-1.5">
                  <DomainBadge domainName={dom.name} badgeColor={dom.badgeColor} />
                  <div className="truncate text-xs text-muted-foreground">
                    {dom.brandName} · {dom.mailboxCount} 个邮箱
                  </div>
                </div>
                <DnsHealthBadge health={dom.dnsHealth} />
              </Link>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
