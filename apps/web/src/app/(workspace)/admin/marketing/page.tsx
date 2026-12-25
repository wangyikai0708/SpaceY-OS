'use client';

import React from 'react';
import { Megaphone, ShieldCheck, Split } from 'lucide-react';
import { Badge } from '@/components/ui/badge';

export default function AdminMarketingPlaceholderPage() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center justify-center p-6 text-center">
      <div className="surface-card w-full space-y-5 p-8">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-primary text-primary-foreground shadow-card">
          <Megaphone className="h-5 w-5" strokeWidth={1.6} />
        </div>
        <div>
          <Badge variant="neutral">阶段三 · Listmonk 预留入口</Badge>
          <h1 className="mt-3 text-lg font-bold tracking-tight text-foreground">
            批量邮件营销与订阅管理（Listmonk）
          </h1>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            本导航入口已按架构规划预留给阶段三 Listmonk 模块。待日常邮件收发（T6 / T7）稳定运行后，将在此接入独立隔离的营销子域与退订/退信治理看板。
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 text-left sm:grid-cols-2">
          <div className="rounded-card bg-surface-subtle p-4">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <Split className="h-4 w-4" strokeWidth={1.5} />
              <span>信誉与子域强隔离</span>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
              营销发信强制使用独立二级子域（如 news.brand.com）与独立发信池，严禁污染日常商务主域信誉。
            </p>
          </div>
          <div className="rounded-card bg-surface-subtle p-4">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <ShieldCheck className="h-4 w-4" strokeWidth={1.5} />
              <span>AWS SNS 自动抑制列表</span>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
              PostgreSQL 16 已预先初始化 suppression_list 与 listmonk 独立子库，支持硬退信/投诉自动剔除。
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
