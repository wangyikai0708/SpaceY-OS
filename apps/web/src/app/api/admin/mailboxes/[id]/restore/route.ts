import { type NextRequest } from 'next/server';
import { requireAdminSession } from '@/lib/server/auth';
import {
  assertSameOrigin,
  getClientIp,
  handleRouteError,
  ok,
} from '@/lib/server/http';
import { restoreMailbox } from '@/lib/server/services/mailbox-service';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    assertSameOrigin(req);
    const session = await requireAdminSession(req);
    const { id } = await context.params;

    const result = await restoreMailbox(id, {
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
