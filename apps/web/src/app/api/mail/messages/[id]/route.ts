import type { NextRequest } from 'next/server';
import { requireActiveSession } from '@/lib/server/auth';
import { handleRouteError, ok } from '@/lib/server/http';
import { getMailMessageDetail } from '@/lib/server/services/mail-service';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const session = await requireActiveSession(req);
    const { id } = await context.params;
    const decodedId = decodeURIComponent(id);
    const loadRemoteImages =
      req.nextUrl.searchParams.get('loadRemoteImages') === '1' ||
      req.nextUrl.searchParams.get('loadRemoteImages') === 'true';

    const detail = await getMailMessageDetail(session.user.id, decodedId, {
      loadRemoteImages,
    });

    return ok(detail);
  } catch (err) {
    return handleRouteError(err);
  }
}
