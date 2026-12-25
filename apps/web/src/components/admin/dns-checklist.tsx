'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { DnsHealthLevel, DnsRecordCheck } from '@/lib/contracts';
import { formatDateTime } from '@/lib/utils';

export function DnsHealthBadge({ health }: { health: DnsHealthLevel }) {
  if (health === 'green') {
    return (
      <Badge variant="success">
        <CheckCircle2 className="h-3 w-3" strokeWidth={1.7} />
        <span>绿灯 · 全部通过</span>
      </Badge>
    );
  }
  if (health === 'yellow') {
    return (
      <Badge variant="warning">
        <AlertTriangle className="h-3 w-3" strokeWidth={1.7} />
        <span>黄灯 · 建议完善</span>
      </Badge>
    );
  }
  return (
    <Badge variant="danger">
      <XCircle className="h-3 w-3" strokeWidth={1.7} />
      <span>红灯 · 必需项缺失</span>
    </Badge>
  );
}

const RECORD_LABELS: Record<DnsRecordCheck['key'], string> = {
  mx: 'MX 入站路由',
  spf: 'SPF 发信授权',
  dkim: 'DKIM 签名公钥',
  dmarc: 'DMARC 策略',
  mail_from: 'Custom MAIL FROM',
};

export function DnsChecklist({
  domainName,
  dnsHealth,
  records,
  lastCheckedAt,
  checking,
  onRecheck,
}: {
  domainName: string;
  dnsHealth: DnsHealthLevel;
  records: DnsRecordCheck[];
  lastCheckedAt: string | null;
  checking: boolean;
  onRecheck: () => void;
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const handleCopy = async (key: string, value: string) => {
    await navigator.clipboard.writeText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1600);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <DnsHealthBadge health={dnsHealth} />
          <span className="text-xs text-muted-foreground">
            上次巡检：{formatDateTime(lastCheckedAt)}
          </span>
        </div>
        <Button variant="primary" size="sm" onClick={onRecheck} disabled={checking}>
          <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} strokeWidth={1.6} />
          <span>{checking ? '实时 DNS 巡检中...' : '一键实时巡检'}</span>
        </Button>
      </div>

      <div className="surface-card overflow-x-auto">
        <table className="w-full min-w-[680px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-border bg-surface-subtle text-[11px] font-semibold text-muted-foreground">
              <th className="px-4 py-2.5">检查项</th>
              <th className="px-3 py-2.5">类型 / 主机记录</th>
              <th className="px-3 py-2.5">期望值（推荐配置）</th>
              <th className="px-3 py-2.5">实测 DNS 解析值</th>
              <th className="px-4 py-2.5 text-right">状态</th>
            </tr>
          </thead>
          <tbody>
            {records.map((rec) => {
              const fqdn = rec.host === '@' ? domainName : `${rec.host}.${domainName}`;
              return (
                <tr key={rec.key} className="border-b border-border last:border-b-0 align-top">
                  <td className="px-4 py-3">
                    <div className="font-semibold text-foreground">{RECORD_LABELS[rec.key]}</div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">
                      {rec.required ? '必需项（未通锁定发信）' : '推荐项（提升送达率）'}
                    </div>
                  </td>
                  <td className="px-3 py-3">
                    <div className="inline-flex items-center gap-1.5">
                      <Badge variant="neutral">{rec.type}</Badge>
                      <span className="font-mono text-[11px] text-foreground">{rec.host}</span>
                    </div>
                    <div className="mt-1 font-mono text-[10.5px] text-muted-foreground">{fqdn}</div>
                  </td>
                  <td className="max-w-[260px] px-3 py-3">
                    <div className="flex items-start justify-between gap-2">
                      <code className="break-all rounded bg-surface-subtle px-2 py-1 font-mono text-[11px] text-foreground">
                        {rec.expectedValue}
                      </code>
                      <button
                        type="button"
                        onClick={() => handleCopy(rec.key, rec.expectedValue)}
                        className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-pill border border-border bg-background text-muted-foreground hover:text-foreground"
                        title="复制期望值"
                      >
                        {copiedKey === rec.key ? (
                          <Check className="h-3 w-3 text-status-success-fg" strokeWidth={1.8} />
                        ) : (
                          <Copy className="h-3 w-3" strokeWidth={1.6} />
                        )}
                      </button>
                    </div>
                    {rec.hint && rec.status !== 'pass' && (
                      <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                        {rec.hint}
                      </p>
                    )}
                  </td>
                  <td className="max-w-[220px] px-3 py-3">
                    {rec.observedValues.length === 0 ? (
                      <span className="text-[11px] text-muted-foreground">未查询到记录</span>
                    ) : (
                      <div className="space-y-1">
                        {rec.observedValues.map((val, idx) => (
                          <div
                            key={`${rec.key}-${idx}`}
                            className="break-all rounded bg-surface-subtle px-2 py-0.5 font-mono text-[10.5px] text-foreground/85"
                          >
                            {val}
                          </div>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {rec.status === 'pass' && (
                      <Badge variant="success">
                        <CheckCircle2 className="h-3 w-3" strokeWidth={1.7} />
                        <span>通过</span>
                      </Badge>
                    )}
                    {rec.status === 'warn' && (
                      <Badge variant="warning">
                        <AlertTriangle className="h-3 w-3" strokeWidth={1.7} />
                        <span>警告</span>
                      </Badge>
                    )}
                    {rec.status === 'fail' && (
                      <Badge variant="danger">
                        <XCircle className="h-3 w-3" strokeWidth={1.7} />
                        <span>缺失/异常</span>
                      </Badge>
                    )}
                    {rec.status === 'pending' && (
                      <Badge variant="neutral">
                        <Clock className="h-3 w-3" strokeWidth={1.7} />
                        <span>待巡检</span>
                      </Badge>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
