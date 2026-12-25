import { type NextRequest } from 'next/server';
import {
  appearancePatchSchema,
  getWorkspaceAppearance,
  mergeAppearanceConfig,
  updateWorkspaceAppearance,
} from '@/lib/server/appearance';
import { recordAuditLog } from '@/lib/server/audit';
import { getSessionFromRequest, isAdminRole, requireActiveSession } from '@/lib/server/auth';
import { query } from '@/lib/server/db';
import {
  AppError,
  assertSameOrigin,
  getClientIp,
  handleRouteError,
  ok,
} from '@/lib/server/http';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const workspaceAppearance = await getWorkspaceAppearance();
    const session = await getSessionFromRequest(req);
    const effective =
      session && session.status === 'active'
        ? mergeAppearanceConfig(workspaceAppearance, session.user.appearance_override)
        : workspaceAppearance;
    return ok({
      effective,
      workspaceDefault: workspaceAppearance,
      personalOverride:
        session && session.status === 'active' ? session.user.appearance_override : null,
    });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireActiveSession(req);
    const body = await req.json().catch(() => null);
    const parsed = appearancePatchSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '主题参数无效');
    }

    const { scope, ...patch } = parsed.data;
    if (scope === 'workspace') {
      if (!isAdminRole(session.user.role)) {
        throw new AppError(403, 'FORBIDDEN', '仅管理员可修改全站默认外观与品牌白标配置');
      }
      const nextWorkspace = await updateWorkspaceAppearance(patch);
      await recordAuditLog({
        actorUserId: session.user.id,
        actorEmail: session.user.email,
        action: 'settings.workspace_appearance_updated',
        targetType: 'workspace_settings',
        targetId: '1',
        summary: `更新全站默认主题与品牌配置（${nextWorkspace.mode} / ${nextWorkspace.accent}）`,
        metadata: patch as Record<string, unknown>,
        ipAddress: getClientIp(req),
      });
      const effective = mergeAppearanceConfig(nextWorkspace, session.user.appearance_override);
      return ok({ effective, workspaceDefault: nextWorkspace });
    }

    const currentOverride = session.user.appearance_override ?? {};
    const nextOverride = {
      ...currentOverride,
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.accent !== undefined ? { accent: patch.accent } : {}),
      ...(patch.domainBadgeStyle !== undefined ? { domainBadgeStyle: patch.domainBadgeStyle } : {}),
      ...(patch.layout !== undefined ? { layout: patch.layout } : {}),
      ...(patch.density !== undefined ? { density: patch.density } : {}),
      ...(patch.radius !== undefined ? { radius: patch.radius } : {}),
    };

    await query(
      'UPDATE workspace_users SET appearance_override = $1::jsonb, updated_at = NOW() WHERE id = $2',
      [JSON.stringify(nextOverride), session.user.id],
    );

    const workspaceAppearance = await getWorkspaceAppearance();
    const effective = mergeAppearanceConfig(workspaceAppearance, nextOverride);
    return ok({
      effective,
      workspaceDefault: workspaceAppearance,
      personalOverride: nextOverride,
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
