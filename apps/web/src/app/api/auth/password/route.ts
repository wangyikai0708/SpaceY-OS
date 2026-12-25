import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { recordAuditLog } from '@/lib/server/audit';
import { requireActiveSession } from '@/lib/server/auth';
import { hashPassword, verifyPassword } from '@/lib/server/crypto';
import { query } from '@/lib/server/db';
import {
  AppError,
  assertSameOrigin,
  getClientIp,
  handleRouteError,
  ok,
} from '@/lib/server/http';

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前密码'),
  newPassword: z.string().min(10, '新密码长度至少 10 位').max(128),
});

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireActiveSession(req);
    const body = await req.json().catch(() => null);
    const parsed = changePasswordSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '参数无效');
    }

    if (!verifyPassword(parsed.data.currentPassword, session.user.password_hash)) {
      throw new AppError(401, 'UNAUTHORIZED', '当前密码不正确');
    }

    const nextHash = hashPassword(parsed.data.newPassword);
    await query('UPDATE workspace_users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [
      nextHash,
      session.user.id,
    ]);

    await recordAuditLog({
      actorUserId: session.user.id,
      actorEmail: session.user.email,
      action: 'auth.password_changed',
      targetType: 'workspace_user',
      targetId: session.user.id,
      summary: `用户 ${session.user.email} 修改了平台登录密码`,
      ipAddress: getClientIp(req),
    });

    return ok({ changed: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
