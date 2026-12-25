import { type NextRequest } from 'next/server';
import { z } from 'zod';
import {
  getSessionFromRequest,
  setSessionCookie,
  verifyMfaAndUpgradeSession,
} from '@/lib/server/auth';
import { getServerEnv } from '@/lib/server/env';
import {
  AppError,
  assertSameOrigin,
  getClientIp,
  handleRouteError,
  ok,
} from '@/lib/server/http';

const verifySchema = z.object({
  code: z.string().trim().min(6, '请输入 6 位动态验证码或 8 位一次性恢复码').max(20),
});

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await getSessionFromRequest(req);
    if (!session) {
      throw new AppError(401, 'UNAUTHORIZED', '预登录会话已失效，请重新输入账号密码');
    }

    const body = await req.json().catch(() => null);
    const parsed = verifySchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '验证码格式错误');
    }

    const result = await verifyMfaAndUpgradeSession({
      session,
      code: parsed.data.code,
      ipAddress: getClientIp(req),
    });

    const response = ok({
      verified: true,
      usedRecoveryCode: result.usedRecoveryCode,
      user: result.user,
    });

    const env = getServerEnv();
    const rawToken = req.cookies.get(env.sessionCookieName)?.value;
    if (rawToken) {
      setSessionCookie(response, rawToken, result.sessionTtlSeconds);
    }

    return response;
  } catch (err) {
    return handleRouteError(err);
  }
}
