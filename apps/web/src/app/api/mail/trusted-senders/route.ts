import type { NextRequest } from 'next/server';
import { requireActiveSession } from '@/lib/server/auth';
import { assertSameOrigin, fail, handleRouteError, ok } from '@/lib/server/http';
import { addTrustedImageSender, trustedSenderSchema } from '@/lib/server/services/mail-service';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireActiveSession(req);
    const body = await req.json();
    const parsed = trustedSenderSchema.safeParse(body);
    if (!parsed.success) {
      return fail(
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? '请输入有效的发件人邮箱',
      );
    }

    const result = await addTrustedImageSender(session.user.id, parsed.data.senderAddress);
    return ok(result, { status: 201 });
  } catch (err) {
    return handleRouteError(err);
  }
}
