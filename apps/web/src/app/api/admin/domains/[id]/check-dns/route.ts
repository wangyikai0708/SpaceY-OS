import { type NextRequest } from 'next/server';
import { requireAdminSession } from '@/lib/server/auth';
import {
  assertSameOrigin,
  getClientIp,
  handleRouteError,
  ok,
} from '@/lib/server/http';
import { runDomainDnsCheck } from '@/lib/server/services/domain-service';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    assertSameOrigin(req);
    const session = await requireAdminSession(req);
    const { id } = await context.params;

    const updated = await runDomainDnsCheck(id, {
      id: session.user.id,
      email: session.user.email,
      ipAddress: getClientIp(req),
    });
    return ok(updated);
  } catch (err) {
    return handleRouteError(err);
  }
}
