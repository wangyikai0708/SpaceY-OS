import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { authenticateWithPassword, setSessionCookie } from '@/lib/server/auth';
import {
  AppError,
  assertSameOrigin,
  getClientIp,
  handleRouteError,
  ok,
} from '@/lib/server/http';

const loginSchema = z.object({
  email: z.string().trim().email('请输入有效的邮箱账号'),
  password: z.string().min(1, '请输入密码'),
});

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const body = await req.json().catch(() => null);
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '参数校验失败');
    }

    const result = await authenticateWithPassword({
      email: parsed.data.email,
      password: parsed.data.password,
      ipAddress: getClientIp(req),
      userAgent: req.headers.get('user-agent'),
    });

    const response = ok({
      nextStep: result.nextStep,
      mfaRequired: result.mfaRequired,
      mfaEnrolled: result.mfaEnrolled,
      ...(result.user ? { user: result.user } : {}),
    });
    setSessionCookie(response, result.rawSessionToken, result.sessionTtlSeconds);
    return response;
  } catch (err) {
    return handleRouteError(err);
  }
}
