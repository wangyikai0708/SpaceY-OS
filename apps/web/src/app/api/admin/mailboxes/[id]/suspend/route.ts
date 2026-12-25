import { type NextRequest } from 'next/server';
import { requireAdminSession } from '@/lib/server/auth';
import {
  AppError,
  assertSameOrigin,
  getClientIp,
  handleRouteError,
  ok,
} from '@/lib/server/http';
import {
  suspendMailbox,
  suspendMailboxSchema,
} from '@/lib/server/services/mailbox-service';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    assertSameOrigin(req);
    const session = await requireAdminSession(req);
    const { id } = await context.params;
    const body = await req.json().catch(() => null);
    const parsed = suspendMailboxSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '停用策略参数无效');
    }

    const result = await suspendMailbox(id, parsed.data, {
      id: session.user.id,
      email: session.user.email,
      ipAddress: getClientIp(req),
    });

    return ok(result.mailbox, {
      meta: result.warning ? { warning: result.warning } : undefined,
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
