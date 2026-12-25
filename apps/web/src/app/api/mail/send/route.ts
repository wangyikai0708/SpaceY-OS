import type { NextRequest } from 'next/server';
import { requireActiveSession } from '@/lib/server/auth';
import { assertSameOrigin, fail, getClientIp, handleRouteError, ok } from '@/lib/server/http';
import { sendMailMessage, sendMailSchema } from '@/lib/server/services/mail-service';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireActiveSession(req);
    const body = await req.json();
    const parsed = sendMailSchema.safeParse(body);
    if (!parsed.success) {
      return fail(
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? '发信请求校验失败',
      );
    }

    const result = await sendMailMessage(
      session.user.id,
      { email: session.user.email, ipAddress: getClientIp(req) },
      parsed.data,
    );
    return ok(result, { status: 201 });
  } catch (err) {
    return handleRouteError(err);
  }
}
