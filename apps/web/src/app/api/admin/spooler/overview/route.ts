import { type NextRequest } from 'next/server';
import { requireAdminSession } from '@/lib/server/auth';
import { handleRouteError, ok } from '@/lib/server/http';
import { getSpoolerOverview } from '@/lib/server/services/mailbox-service';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    await requireAdminSession(req);
    const overview = await getSpoolerOverview();
    return ok(overview);
  } catch (err) {
    return handleRouteError(err);
  }
}
