import { type NextRequest } from 'next/server';
import { beginMfaEnrollment, getSessionFromRequest } from '@/lib/server/auth';
import {
  AppError,
  assertSameOrigin,
  getClientIp,
  handleRouteError,
  ok,
} from '@/lib/server/http';

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await getSessionFromRequest(req);
    if (!session) {
      throw new AppError(401, 'UNAUTHORIZED', '请先登录账号再绑定 TOTP MFA');
    }
    // Allow enrollment either in mfa_pending (when MFA is not yet enabled) or in active session (re-binding)
    if (session.status === 'mfa_pending' && session.user.mfa_enabled) {
      throw new AppError(403, 'FORBIDDEN', '账号已绑定 MFA，请直接输入验证码完成登录');
    }

    const enrollment = await beginMfaEnrollment(session, getClientIp(req));
    return ok(enrollment);
  } catch (err) {
    return handleRouteError(err);
  }
}
