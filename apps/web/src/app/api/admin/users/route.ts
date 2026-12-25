import { type NextRequest } from 'next/server';
import type { WorkspaceRole, WorkspaceUserOption } from '@/lib/contracts';
import { requireAdminSession } from '@/lib/server/auth';
import { query } from '@/lib/server/db';
import { handleRouteError, ok } from '@/lib/server/http';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    await requireAdminSession(req);
    const res = await query<{
      id: string;
      email: string;
      display_name: string;
      role: WorkspaceRole;
      is_active: boolean;
      mfa_enabled: boolean;
    }>(
      `SELECT id, email, display_name, role, is_active, mfa_enabled
       FROM workspace_users
       WHERE is_active = TRUE
       ORDER BY created_at ASC`,
    );

    const items: WorkspaceUserOption[] = res.rows.map((r) => ({
      id: r.id,
      email: r.email,
      displayName: r.display_name,
      role: r.role,
      isActive: r.is_active,
      mfaEnabled: r.mfa_enabled,
    }));

    return ok({ items });
  } catch (err) {
    return handleRouteError(err);
  }
}
