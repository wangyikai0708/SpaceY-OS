import { type NextRequest } from 'next/server';
import { requireAdminSession } from '@/lib/server/auth';
import {
  assertSameOrigin,
  getClientIp,
  handleRouteError,
  ok,
} from '@/lib/server/http';
import { reconcileSpoolerWhitelist } from '@/lib/server/services/mailbox-service';

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireAdminSession(req);
    const report = await reconcileSpoolerWhitelist({
      id: session.user.id,
      email: session.user.email,
      ipAddress: getClientIp(req),
    });
    return ok(report);
  } catch (err) {
    return handleRouteError(err);
  }
}
