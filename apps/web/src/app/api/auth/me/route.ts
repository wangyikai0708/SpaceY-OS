import { type NextRequest } from 'next/server';
import { loadCurrentUser, requireActiveSession } from '@/lib/server/auth';
import { handleRouteError, ok } from '@/lib/server/http';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const session = await requireActiveSession(req);
    const user = await loadCurrentUser(session);
    return ok(user);
  } catch (err) {
    return handleRouteError(err);
  }
}
