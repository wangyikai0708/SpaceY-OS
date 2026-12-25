import type { NextRequest } from 'next/server';
import { requireActiveSession } from '@/lib/server/auth';
import { assertSameOrigin, fail, handleRouteError, ok } from '@/lib/server/http';
import { batchActionSchema, batchUpdateMessages } from '@/lib/server/services/mail-service';

export const dynamic = 'force-dynamic';

export async function PATCH(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireActiveSession(req);
    const body = await req.json();
    const parsed = batchActionSchema.safeParse(body);
    if (!parsed.success) {
      return fail(
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? '批量操作参数无效',
      );
    }

    const result = await batchUpdateMessages(session.user.id, parsed.data);
    return ok(result);
  } catch (err) {
    return handleRouteError(err);
  }
}
