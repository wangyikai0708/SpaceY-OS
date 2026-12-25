import type { NextRequest } from 'next/server';
import { requireActiveSession } from '@/lib/server/auth';
import { assertSameOrigin, fail, handleRouteError, ok } from '@/lib/server/http';
import { draftMailSchema, saveMailDraft } from '@/lib/server/services/mail-service';

export const dynamic = 'force-dynamic';

export async function PUT(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireActiveSession(req);
    const body = await req.json();
    const parsed = draftMailSchema.safeParse(body);
    if (!parsed.success) {
      return fail(
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? '草稿数据校验失败',
      );
    }

    const result = await saveMailDraft(session.user.id, parsed.data);
    return ok(result);
  } catch (err) {
    return handleRouteError(err);
  }
}
