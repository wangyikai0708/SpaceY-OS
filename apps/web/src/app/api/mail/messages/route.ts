import type { NextRequest } from 'next/server';
import { requireActiveSession } from '@/lib/server/auth';
import { handleRouteError, ok } from '@/lib/server/http';
import { listMailMessages } from '@/lib/server/services/mail-service';

export const dynamic = 'force-dynamic';

function parseBoolParam(v: string | null): boolean {
  return v === '1' || v === 'true';
}

export async function GET(req: NextRequest) {
  try {
    const session = await requireActiveSession(req);
    const sp = req.nextUrl.searchParams;
    const rawLimit = Number(sp.get('limit') ?? '30');
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, rawLimit) : 30;

    const result = await listMailMessages(session.user.id, {
      scope: sp.get('scope'),
      folder: sp.get('folder'),
      q: sp.get('q'),
      unread: parseBoolParam(sp.get('unread')),
      starred: parseBoolParam(sp.get('starred')),
      hasAttachment: parseBoolParam(sp.get('hasAttachment')),
      cursor: sp.get('cursor'),
      limit,
    });

    return ok(result.data, { meta: result.meta });
  } catch (err) {
    return handleRouteError(err);
  }
}
