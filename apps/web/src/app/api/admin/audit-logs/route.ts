import { type NextRequest } from 'next/server';
import type { AuditLogItem } from '@/lib/contracts';
import { requireAdminSession } from '@/lib/server/auth';
import { query } from '@/lib/server/db';
import { handleRouteError, ok } from '@/lib/server/http';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    await requireAdminSession(req);
    const sp = req.nextUrl.searchParams;
    const action = sp.get('action')?.trim() || undefined;
    const page = Math.max(1, Number(sp.get('page') || '1') || 1);
    const limit = Math.min(100, Math.max(1, Number(sp.get('limit') || '30') || 30));
    const offset = (page - 1) * limit;

    const params: unknown[] = [];
    let where = '';
    if (action && action !== 'all') {
      params.push(`${action}%`);
      where = 'WHERE action LIKE $1';
    }

    const countRes = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM audit_logs ${where}`,
      params,
    );
    const total = Number(countRes.rows[0]?.count ?? 0);

    const rowsRes = await query<{
      id: string;
      actor_user_id: string | null;
      actor_email: string;
      action: string;
      target_type: string;
      target_id: string;
      summary: string;
      metadata: Record<string, unknown> | null;
      ip_address: string | null;
      created_at: Date | string;
    }>(
      `SELECT id, actor_user_id, actor_email, action, target_type, target_id, summary, metadata, ip_address, created_at
       FROM audit_logs
       ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    const items: AuditLogItem[] = rowsRes.rows.map((r) => ({
      id: r.id,
      actorUserId: r.actor_user_id,
      actorEmail: r.actor_email,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      summary: r.summary,
      metadata: r.metadata ?? {},
      ipAddress: r.ip_address,
      createdAt: new Date(r.created_at).toISOString(),
    }));

    return ok(
      { items, page, limit },
      { meta: { total, hasMore: offset + items.length < total } },
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
