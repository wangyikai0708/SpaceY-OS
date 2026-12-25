'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, ScrollText } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { AuditLogItem } from '@/lib/contracts';
import { formatDateTime } from '@/lib/utils';

export default function AdminAuditPage() {
  const [logs, setLogs] = useState<AuditLogItem[]>([]);
  const [actionFilter, setActionFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadLogs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ page: String(page), limit: '30' });
      if (actionFilter !== 'all') qs.set('action', actionFilter);
      const res = await bffRequest<{ items: AuditLogItem[] }>(
        `/api/admin/audit-logs?${qs.toString()}`,
      );
      setLogs(res.data.items);
      setTotal(res.meta?.total ?? res.data.items.length);
      setHasMore(Boolean(res.meta?.hasMore));
    } catch (err) {
      setError(err instanceof BffClientError ? err.message : '加载审计日志失败');
    } finally {
      setLoading(false);
    }
  }, [actionFilter, page]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  return (
    <div className="space-y-5 p-5 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-foreground">安全与管理审计日志</h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            完整记录登录鉴权、TOTP MFA、域名巡检、邮箱建号/停用及 Edge Spooler 白名单对账操作（共 {total} 条）
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={loadLogs} disabled={loading}>
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.5} />
          <span>刷新</span>
        </Button>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {[
          { key: 'all', label: '全部事件' },
          { key: 'auth.', label: '登录与 MFA' },
          { key: 'domain.', label: '域名与 DNS' },
          { key: 'mailbox.', label: '邮箱账号变更' },
          { key: 'spooler.', label: 'Edge Spooler 同步' },
          { key: 'settings.', label: '主题与品牌' },
        ].map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => {
              setActionFilter(item.key);
              setPage(1);
            }}
            className={`rounded-pill px-3.5 py-1.5 text-xs font-medium transition-all ${
              actionFilter === item.key
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'border border-border bg-background text-foreground/80 hover:bg-surface-subtle'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-card border border-status-danger-fg/20 bg-status-danger-bg px-4 py-3 text-xs text-status-danger-fg">
          {error}
        </div>
      )}

      <div className="surface-card overflow-x-auto">
        {loading ? (
          <div className="p-10 text-center text-xs text-muted-foreground">正在加载审计记录...</div>
        ) : logs.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-12 text-center text-xs text-muted-foreground">
            <ScrollText className="h-6 w-6" strokeWidth={1.5} />
            <span>暂无审计日志记录</span>
          </div>
        ) : (
          <table className="w-full min-w-[760px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-surface-subtle text-[11px] font-semibold text-muted-foreground">
                <th className="px-4 py-3">时间</th>
                <th className="px-3 py-3">操作人</th>
                <th className="px-3 py-3">动作类型</th>
                <th className="px-3 py-3">详情摘要</th>
                <th className="px-4 py-3 text-right">来源 IP</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((log) => (
                <tr key={log.id} className="border-b border-border last:border-b-0">
                  <td className="tabular-nums-strict whitespace-nowrap px-4 py-3 text-[11px] text-muted-foreground">
                    {formatDateTime(log.createdAt)}
                  </td>
                  <td className="px-3 py-3 font-mono text-[11px] text-foreground">
                    {log.actorEmail}
                  </td>
                  <td className="px-3 py-3">
                    <Badge variant="neutral">{log.action}</Badge>
                  </td>
                  <td className="px-3 py-3 text-foreground/90">{log.summary}</td>
                  <td className="px-4 py-3 text-right font-mono text-[11px] text-muted-foreground">
                    {log.ipAddress ?? '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="flex items-center justify-end gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={page <= 1}
          onClick={() => setPage((p) => Math.max(1, p - 1))}
        >
          上一页
        </Button>
        <span className="tabular-nums-strict text-xs text-muted-foreground">第 {page} 页</span>
        <Button
          variant="secondary"
          size="sm"
          disabled={!hasMore}
          onClick={() => setPage((p) => p + 1)}
        >
          下一页
        </Button>
      </div>
    </div>
  );
}
