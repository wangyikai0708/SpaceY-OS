import { type NextRequest } from 'next/server';
import { clearSessionCookie, destroySession } from '@/lib/server/auth';
import { getServerEnv } from '@/lib/server/env';
import { assertSameOrigin, handleRouteError, ok } from '@/lib/server/http';

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const env = getServerEnv();
    const rawToken = req.cookies.get(env.sessionCookieName)?.value;
    await destroySession(rawToken);
    const response = ok({ loggedOut: true });
    clearSessionCookie(response);
    return response;
  } catch (err) {
    return handleRouteError(err);
  }
}
