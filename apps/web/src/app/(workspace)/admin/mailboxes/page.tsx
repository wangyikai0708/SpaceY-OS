'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  AlertTriangle,
  Archive,
  Ban,
  CheckCircle2,
  Edit3,
  KeyRound,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import { PasswordAsciiWarning } from '@/components/admin/password-ascii-warning';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DomainBadge } from '@/components/ui/domain-badge';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { bffRequest, BffClientError } from '@/lib/api/client';
import type { DomainItem, MailboxItem, WorkspaceUserOption } from '@/lib/contracts';
import { inspectPasswordAscii } from '@/lib/password-policy';
import { formatBytes, formatUsedBytes } from '@/lib/utils';

function generateStrongPassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => chars[b % chars.length]).join('');
}

function MailboxesPageInner() {
  const searchParams = useSearchParams();
  const initialDomainId = searchParams.get('domainId') || '';

  const [mailboxes, setMailboxes] = useState<MailboxItem[]>([]);
  const [domains, setDomains] = useState<DomainItem[]>([]);
  const [users, setUsers] = useState<WorkspaceUserOption[]>([]);
  const [domainFilter, setDomainFilter] = useState(initialDomainId);
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [reconciling, setReconciling] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'warn' | 'err'; text: string } | null>(
    null,
  );

  // Create Modal State
  const [createOpen, setCreateOpen] = useState(false);
  const [cDomainId, setCDomainId] = useState('');
  const [cLocalPart, setCLocalPart] = useState('');
  const [cDisplayName, setCDisplayName] = useState('');
  const [cPassword, setCPassword] = useState('');
  const [cQuotaGb, setCQuotaGb] = useState('2');
  const [cAliases, setCAliases] = useState('');
  const [cDailyLimit, setCDailyLimit] = useState('200');
  const [cBoundUsers, setCBoundUsers] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  // Edit Modal State
  const [editTarget, setEditTarget] = useState<MailboxItem | null>(null);
  const [eDisplayName, setEDisplayName] = useState('');
  const [eQuotaGb, setEQuotaGb] = useState('2');
  const [eAliases, setEAliases] = useState('');
  const [eDailyLimit, setEDailyLimit] = useState('200');
  const [eNewPassword, setENewPassword] = useState('');
  const [eBoundUsers, setEBoundUsers] = useState<string[]>([]);

  // Suspend Modal State
  const [suspendTarget, setSuspendTarget] = useState<MailboxItem | null>(null);
  const [suspendStrategy, setSuspendStrategy] = useState<'archive' | 'reject'>('archive');
  const [archiveForwardTo, setArchiveForwardTo] = useState('');
  const [suspendReason, setSuspendReason] = useState('');

  // Delete Modal State
  const [deleteTarget, setDeleteTarget] = useState<MailboxItem | null>(null);
  const [confirmAddress, setConfirmAddress] = useState('');

  const loadMeta = useCallback(async () => {
    try {
      const [domRes, usrRes] = await Promise.all([
        bffRequest<{ items: DomainItem[] }>('/api/admin/domains'),
        bffRequest<{ items: WorkspaceUserOption[] }>('/api/admin/users'),
      ]);
      setDomains(domRes.data.items);
      setUsers(usrRes.data.items);
      if (!cDomainId && domRes.data.items.length > 0) {
        setCDomainId(initialDomainId || domRes.data.items[0]!.id);
      }
    } catch {
      // handled in list load
    }
  }, [cDomainId, initialDomainId]);

  const loadMailboxes = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (domainFilter) qs.set('domainId', domainFilter);
      if (statusFilter !== 'all') qs.set('status', statusFilter);
      if (search.trim()) qs.set('q', search.trim());
      const res = await bffRequest<{ items: MailboxItem[] }>(
        `/api/admin/mailboxes?${qs.toString()}`,
      );
      setMailboxes(res.data.items);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '加载邮箱列表失败',
      });
    } finally {
      setLoading(false);
    }
  }, [domainFilter, statusFilter, search]);

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  useEffect(() => {
    void loadMailboxes();
  }, [loadMailboxes]);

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
        text: `全量白名单对账成功：已同步 ${res.data.syncedMailboxes} 个邮箱（${res.data.syncedAddresses} 条地址），边缘版本 v${res.data.whitelistVersion}`,
      });
      await loadMailboxes();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '全量对账失败',
      });
    } finally {
      setReconciling(false);
    }
  };

  const cPasswordCheck = inspectPasswordAscii(cPassword);
  const eNewPasswordCheck = inspectPasswordAscii(eNewPassword);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (cPasswordCheck.hasNonAscii) {
      setFeedback({
        type: 'err',
        text: cPasswordCheck.warningMessage ?? '邮箱密码仅支持半角 ASCII 字符',
      });
      return;
    }
    setSubmitting(true);
    setFeedback(null);
    try {
      const gb = Math.max(0, Number(cQuotaGb) || 0);
      const aliases = cAliases
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await bffRequest<MailboxItem>('/api/admin/mailboxes', {
        method: 'POST',
        body: JSON.stringify({
          domainId: cDomainId,
          localPart: cLocalPart,
          displayName: cDisplayName,
          password: cPassword,
          quotaBytes: gb === 0 ? 0 : Math.round(gb * 1024 * 1024 * 1024),
          aliases,
          dailySendLimit: Number(cDailyLimit) || 200,
          boundUserIds: cBoundUsers,
        }),
      });
      setCreateOpen(false);
      setCLocalPart('');
      setCDisplayName('');
      setCPassword('');
      setCAliases('');
      setFeedback({
        type: res.meta?.warning ? 'warn' : 'ok',
        text: res.meta?.warning ?? `已创建邮箱 ${res.data.address} 并同步至 VPS Edge Spooler 白名单`,
      });
      await loadMailboxes();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '创建邮箱失败',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const openEditModal = (mbx: MailboxItem) => {
    setEditTarget(mbx);
    setEDisplayName(mbx.displayName);
    setEQuotaGb(mbx.quotaBytes === 0 ? '0' : String(Math.round(mbx.quotaBytes / 1024 ** 3)));
    setEAliases(mbx.aliases.join(', '));
    setEDailyLimit(String(mbx.dailySendLimit));
    setENewPassword('');
    setEBoundUsers(mbx.boundUserIds);
  };

  const handleEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    if (eNewPassword.trim() && eNewPasswordCheck.hasNonAscii) {
      setFeedback({
        type: 'err',
        text: eNewPasswordCheck.warningMessage ?? '邮箱密码仅支持半角 ASCII 字符',
      });
      return;
    }
    setSubmitting(true);
    setFeedback(null);
    try {
      const gb = Math.max(0, Number(eQuotaGb) || 0);
      const aliases = eAliases
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await bffRequest<MailboxItem>(`/api/admin/mailboxes/${editTarget.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          displayName: eDisplayName,
          quotaBytes: gb === 0 ? 0 : Math.round(gb * 1024 * 1024 * 1024),
          aliases,
          dailySendLimit: Number(eDailyLimit) || 200,
          boundUserIds: eBoundUsers,
          ...(eNewPassword.trim() ? { newPassword: eNewPassword.trim() } : {}),
        }),
      });
      setEditTarget(null);
      setFeedback({
        type: res.meta?.warning ? 'warn' : 'ok',
        text: res.meta?.warning ?? `已更新邮箱 ${res.data.address} 配置并同步白名单`,
      });
      await loadMailboxes();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '更新邮箱失败',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSuspend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!suspendTarget) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await bffRequest<MailboxItem>(
        `/api/admin/mailboxes/${suspendTarget.id}/suspend`,
        {
          method: 'POST',
          body: JSON.stringify({
            strategy: suspendStrategy,
            ...(suspendStrategy === 'archive' && archiveForwardTo.trim()
              ? { archiveForwardTo: archiveForwardTo.trim() }
              : {}),
            ...(suspendReason.trim() ? { reason: suspendReason.trim() } : {}),
          }),
        },
      );
      setSuspendTarget(null);
      setArchiveForwardTo('');
      setSuspendReason('');
      setFeedback({
        type: res.meta?.warning ? 'warn' : 'ok',
        text:
          res.meta?.warning ??
          `已停用邮箱 ${res.data.address}（策略：${suspendStrategy === 'reject' ? '直接拒收 550' : '只读归档'}）`,
      });
      await loadMailboxes();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '停用账号失败',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleRestore = async (mbx: MailboxItem) => {
    setFeedback(null);
    try {
      const res = await bffRequest<MailboxItem>(`/api/admin/mailboxes/${mbx.id}/restore`, {
        method: 'POST',
      });
      setFeedback({
        type: res.meta?.warning ? 'warn' : 'ok',
        text: res.meta?.warning ?? `已恢复邮箱 ${res.data.address} 为正常启用状态并写回边缘白名单`,
      });
      await loadMailboxes();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '恢复邮箱失败',
      });
    }
  };

  const handleDelete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deleteTarget) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await bffRequest<{ deleted: boolean; address: string }>(
        `/api/admin/mailboxes/${deleteTarget.id}`,
        {
          method: 'DELETE',
          body: JSON.stringify({ confirmAddress }),
        },
      );
      setDeleteTarget(null);
      setConfirmAddress('');
      setFeedback({
        type: res.meta?.warning ? 'warn' : 'ok',
        text: res.meta?.warning ?? `已永久删除邮箱 ${res.data.address} 并清理边缘白名单`,
      });
      await loadMailboxes();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof BffClientError ? err.message : '删除邮箱失败',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const toggleUserInList = (uid: string, list: string[], setter: (v: string[]) => void) => {
    setter(list.includes(uid) ? list.filter((x) => x !== uid) : [...list, uid]);
  };

  return (
    <div className="space-y-5 p-5 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-foreground">
            多域名邮箱账号、别名与停用策略
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            通过 BFF 统一操作树莓派 Stalwart REST API，并实时联动 VPS Edge Spooler 收件人白名单
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={handleReconcile} disabled={reconciling}>
            <RefreshCw className={`h-3.5 w-3.5 ${reconciling ? 'animate-spin' : ''}`} strokeWidth={1.5} />
            <span>{reconciling ? '全量对账中...' : '全量白名单对账'}</span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setCPassword(generateStrongPassword());
              setCreateOpen(true);
            }}
            disabled={domains.length === 0}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.7} />
            <span>新建邮箱账号</span>
          </Button>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={domainFilter}
            onChange={(e) => setDomainFilter(e.target.value)}
            className="h-9 rounded-pill border border-border bg-background px-3.5 text-xs text-foreground focus:border-primary focus:outline-none"
          >
            <option value="">全部域名</option>
            {domains.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="h-9 rounded-pill border border-border bg-background px-3.5 text-xs text-foreground focus:border-primary focus:outline-none"
          >
            <option value="all">全部状态</option>
            <option value="active">正常启用</option>
            <option value="suspended_archive">只读归档</option>
            <option value="suspended_reject">直接拒收 (550)</option>
          </select>
        </div>

        <div className="relative w-full sm:w-64">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            strokeWidth={1.5}
          />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索邮箱地址、别名或显示名..."
            className="h-9 rounded-pill pl-8 text-xs"
          />
        </div>
      </div>

      {feedback && (
        <div
          className={`rounded-card border px-4 py-3 text-xs ${
            feedback.type === 'ok'
              ? 'border-status-success-fg/20 bg-status-success-bg text-status-success-fg'
              : feedback.type === 'warn'
                ? 'border-status-warning-fg/20 bg-status-warning-bg text-status-warning-fg'
                : 'border-status-danger-fg/20 bg-status-danger-bg text-status-danger-fg'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Mailboxes Table */}
      <div className="surface-card overflow-x-auto">
        {loading ? (
          <div className="p-10 text-center text-xs text-muted-foreground">正在加载邮箱账号...</div>
        ) : mailboxes.length === 0 ? (
          <div className="p-12 text-center text-xs text-muted-foreground">
            {domains.length === 0
              ? '尚未添加任何域名，请先前往「域名与 DNS 巡检」添加域名后再创建邮箱账号。'
              : '暂无符合筛选条件的邮箱账号，点击右上角「新建邮箱账号」快速创建。'}
          </div>
        ) : (
          <table className="w-full min-w-[880px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-surface-subtle text-[11px] font-semibold text-muted-foreground">
                <th className="px-4 py-3">邮箱账号 / 显示名</th>
                <th className="px-3 py-3">所属域名</th>
                <th className="px-3 py-3">别名</th>
                <th className="px-3 py-3">存储配额</th>
                <th className="px-3 py-3">账号状态</th>
                <th className="px-3 py-3">Spooler 白名单</th>
                <th className="px-4 py-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {mailboxes.map((mbx) => {
                const pct =
                  mbx.quotaBytes > 0 ? Math.min(100, Math.round((mbx.usedBytes / mbx.quotaBytes) * 100)) : 0;
                return (
                  <tr
                    key={mbx.id}
                    className="border-b border-border last:border-b-0 hover:bg-surface-subtle/40"
                  >
                    <td className="px-4 py-3.5">
                      <div className="font-mono text-xs font-semibold text-foreground">
                        {mbx.address}
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted-foreground">
                        {mbx.displayName} · 日限发 {mbx.dailySendLimit} 封
                      </div>
                    </td>
                    <td className="px-3 py-3.5">
                      <DomainBadge
                        domainName={mbx.domainName}
                        badgeColor={mbx.domainBadgeColor ?? 'violet'}
                      />
                    </td>
                    <td className="max-w-[200px] px-3 py-3.5">
                      {mbx.aliases.length === 0 ? (
                        <span className="text-[11px] text-muted-foreground">无别名</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {mbx.aliases.map((a) => (
                            <span
                              key={a}
                              className="rounded-pill bg-surface-subtle px-2 py-0.5 font-mono text-[10.5px] text-foreground/80"
                            >
                              {a}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-3.5">
                      <div className="tabular-nums-strict text-[11px] text-foreground">
                        {formatUsedBytes(mbx.usedBytes)} / {formatBytes(mbx.quotaBytes)}
                      </div>
                      <div className="mt-1.5 h-1.5 w-20 overflow-hidden rounded-pill bg-surface-subtle">
                        <div
                          className="h-full rounded-pill bg-primary"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </td>
                    <td className="px-3 py-3.5">
                      {mbx.status === 'active' && <Badge variant="success">正常启用</Badge>}
                      {mbx.status === 'suspended_archive' && (
                        <div>
                          <Badge variant="warning">只读归档</Badge>
                          {mbx.archiveForwardTo && (
                            <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                              → {mbx.archiveForwardTo}
                            </div>
                          )}
                        </div>
                      )}
                      {mbx.status === 'suspended_reject' && (
                        <Badge variant="danger">直接拒收 550</Badge>
                      )}
                    </td>
                    <td className="px-3 py-3.5">
                      {mbx.spoolerSyncStatus === 'synced' ? (
                        <Badge variant="success">
                          <CheckCircle2 className="h-3 w-3" strokeWidth={1.7} />
                          <span>已同步</span>
                        </Badge>
                      ) : (
                        <Badge variant="warning" title={mbx.spoolerLastError ?? undefined}>
                          <AlertTriangle className="h-3 w-3" strokeWidth={1.7} />
                          <span>白名单待同步</span>
                        </Badge>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <div className="inline-flex items-center gap-1">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => openEditModal(mbx)}
                          title="编辑、改配额、别名与重置密码"
                        >
                          <Edit3 className="h-3 w-3" strokeWidth={1.6} />
                          <span>编辑</span>
                        </Button>
                        {mbx.status === 'active' ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              setSuspendTarget(mbx);
                              setSuspendStrategy('archive');
                            }}
                          >
                            <Ban className="h-3 w-3" strokeWidth={1.6} />
                            <span>停用</span>
                          </Button>
                        ) : (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => handleRestore(mbx)}
                          >
                            <RotateCcw className="h-3 w-3" strokeWidth={1.6} />
                            <span>恢复</span>
                          </Button>
                        )}
                        <Button
                          variant="danger"
                          size="sm"
                          onClick={() => {
                            setDeleteTarget(mbx);
                            setConfirmAddress('');
                          }}
                          title="永久删除"
                        >
                          <Trash2 className="h-3 w-3" strokeWidth={1.6} />
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Create Mailbox Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="新建多域名邮箱账号"
        description="将同步在 Stalwart 创建实体账号并推送至 VPS Edge Spooler 边缘白名单"
      >
        <form onSubmit={handleCreate} className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">邮箱前缀 *</label>
              <Input
                required
                placeholder="例如 hi"
                value={cLocalPart}
                onChange={(e) => setCLocalPart(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">所属域名 *</label>
              <select
                required
                value={cDomainId}
                onChange={(e) => setCDomainId(e.target.value)}
                className="flex h-10 w-full rounded-control border border-border bg-background px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
              >
                {domains.map((d) => (
                  <option key={d.id} value={d.id}>
                    @{d.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">发件人显示名 *</label>
            <Input
              required
              placeholder="例如 Brand A Support"
              value={cDisplayName}
              onChange={(e) => setCDisplayName(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-medium text-foreground">
                初始密码（至少 10 位）*
              </label>
              <button
                type="button"
                onClick={() => setCPassword(generateStrongPassword())}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-foreground/80 hover:underline"
              >
                <KeyRound className="h-3 w-3" strokeWidth={1.5} />
                <span>重新生成强密码</span>
              </button>
            </div>
            <Input
              required
              minLength={10}
              value={cPassword}
              onChange={(e) => setCPassword(e.target.value)}
              className="font-mono text-xs"
            />
            <PasswordAsciiWarning password={cPassword} />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">
                配额（GB，0=不限）
              </label>
              <Input
                type="number"
                min={0}
                value={cQuotaGb}
                onChange={(e) => setCQuotaGb(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">每日发信上限</label>
              <Input
                type="number"
                min={1}
                max={5000}
                value={cDailyLimit}
                onChange={(e) => setCDailyLimit(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">
              邮箱别名（逗号分隔，可仅填前缀或完整地址）
            </label>
            <Input
              placeholder="例如 hello, info"
              value={cAliases}
              onChange={(e) => setCAliases(e.target.value)}
            />
          </div>

          {users.length > 0 && (
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">
                授权访问的平台用户（T7 统一收件箱聚合依据，不选则默认授权给当前管理员）
              </label>
              <div className="flex flex-wrap gap-1.5">
                {users.map((u) => (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => toggleUserInList(u.id, cBoundUsers, setCBoundUsers)}
                    className={`rounded-pill border px-2.5 py-1 text-[11px] font-medium ${
                      cBoundUsers.includes(u.id)
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-surface-subtle text-foreground/80'
                    }`}
                  >
                    {u.displayName} ({u.email})
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={submitting || cPasswordCheck.hasNonAscii}>
              {submitting ? '正在创建并同步...' : '创建账号'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Edit Mailbox Modal */}
      <Modal
        open={Boolean(editTarget)}
        onClose={() => setEditTarget(null)}
        title={`编辑邮箱 · ${editTarget?.address ?? ''}`}
        description="修改显示名、配额、别名、授权用户，或留空新密码以保持原密码不变"
      >
        <form onSubmit={handleEdit} className="space-y-4">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">发件人显示名</label>
            <Input
              required
              value={eDisplayName}
              onChange={(e) => setEDisplayName(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">
                配额（GB，0=不限）
              </label>
              <Input
                type="number"
                min={0}
                value={eQuotaGb}
                onChange={(e) => setEQuotaGb(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">每日发信上限</label>
              <Input
                type="number"
                min={1}
                max={5000}
                value={eDailyLimit}
                onChange={(e) => setEDailyLimit(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">
              别名列表（逗号分隔，变更后自动增量同步至 Edge Spooler）
            </label>
            <Input value={eAliases} onChange={(e) => setEAliases(e.target.value)} />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-medium text-foreground">
                重置邮箱密码（可选，至少 10 位）
              </label>
              <button
                type="button"
                onClick={() => setENewPassword(generateStrongPassword())}
                className="text-[11px] font-medium text-foreground/80 hover:underline"
              >
                生成随机密码
              </button>
            </div>
            <Input
              value={eNewPassword}
              onChange={(e) => setENewPassword(e.target.value)}
              placeholder="留空则不修改密码"
              className="font-mono text-xs"
            />
            <PasswordAsciiWarning password={eNewPassword} showHelper={Boolean(eNewPassword)} />
          </div>

          {users.length > 0 && (
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">授权访问用户</label>
              <div className="flex flex-wrap gap-1.5">
                {users.map((u) => (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => toggleUserInList(u.id, eBoundUsers, setEBoundUsers)}
                    className={`rounded-pill border px-2.5 py-1 text-[11px] font-medium ${
                      eBoundUsers.includes(u.id)
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-surface-subtle text-foreground/80'
                    }`}
                  >
                    {u.displayName} ({u.email})
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setEditTarget(null)}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={submitting || eNewPasswordCheck.hasNonAscii}>
              {submitting ? '保存中...' : '保存修改'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Dual-Strategy Suspend Modal */}
      <Modal
        open={Boolean(suspendTarget)}
        onClose={() => setSuspendTarget(null)}
        title={`停用邮箱账号 · ${suspendTarget?.address ?? ''}`}
        description="请选择停用策略；BFF 将同步变更 Stalwart 权限并更新 VPS Edge Spooler 边缘白名单"
      >
        <form onSubmit={handleSuspend} className="space-y-4">
          <div className="space-y-2.5">
            <button
              type="button"
              onClick={() => setSuspendStrategy('archive')}
              className={`w-full rounded-card border-2 p-3.5 text-left transition-all ${
                suspendStrategy === 'archive'
                  ? 'border-primary bg-background shadow-card'
                  : 'border-border bg-surface-subtle'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <Archive className="h-4 w-4" strokeWidth={1.6} />
                <span>策略 B：只读归档（suspended_archive，推荐）</span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                撤销发信权限，保留历史邮件在统一收件箱的只读检索入口；边缘白名单标记为归档态，可随时一键恢复。
              </p>
            </button>

            <button
              type="button"
              onClick={() => setSuspendStrategy('reject')}
              className={`w-full rounded-card border-2 p-3.5 text-left transition-all ${
                suspendStrategy === 'reject'
                  ? 'border-primary bg-background shadow-card'
                  : 'border-border bg-surface-subtle'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <Ban className="h-4 w-4" strokeWidth={1.6} />
                <span>策略 A：直接拒收（suspended_reject · 550 5.1.1）</span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                立即禁用 Stalwart 登录与投递，并将主地址与别名在边缘节点标记为拒收，外部来信直接退回 550 5.1.1。
              </p>
            </button>
          </div>

          {suspendStrategy === 'archive' && (
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-foreground">
                可选：归档来信转发目标邮箱
              </label>
              <Input
                type="email"
                placeholder="例如 ops@brand-a.com（留空则不转发）"
                value={archiveForwardTo}
                onChange={(e) => setArchiveForwardTo(e.target.value)}
              />
            </div>
          )}

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-foreground">停用原因（写入审计日志）</label>
            <Input
              placeholder="例如：项目结束归档 / 账号回收"
              value={suspendReason}
              onChange={(e) => setSuspendReason(e.target.value)}
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setSuspendTarget(null)}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={submitting}>
              {submitting ? '正在执行停用...' : '确认执行停用策略'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Permanent Delete Modal */}
      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title="永久删除邮箱账号（不可逆）"
        description="将永久删除 Stalwart 实体与邮箱数据，并从 VPS Edge Spooler 白名单移除全部关联地址。"
      >
        <form onSubmit={handleDelete} className="space-y-4">
          <div className="rounded-control border border-status-danger-fg/20 bg-status-danger-bg p-3 text-xs text-status-danger-fg">
            请输入完整邮箱地址{' '}
            <span className="font-mono font-bold">{deleteTarget?.address}</span> 以确认删除。
          </div>
          <Input
            required
            placeholder={deleteTarget?.address ?? ''}
            value={confirmAddress}
            onChange={(e) => setConfirmAddress(e.target.value)}
            className="font-mono text-xs"
          />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button
              type="submit"
              variant="danger"
              disabled={
                submitting ||
                confirmAddress.trim().toLowerCase() !== (deleteTarget?.address ?? '').toLowerCase()
              }
            >
              {submitting ? '删除中...' : '确认永久删除'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export default function AdminMailboxesPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-xs text-muted-foreground">加载中...</div>}>
      <MailboxesPageInner />
    </Suspense>
  );
}
