import { checkDbHealth } from '@/lib/server/db';
import { ok } from '@/lib/server/http';

export const dynamic = 'force-dynamic';

export async function GET() {
  const dbOk = await checkDbHealth();
  return ok(
    {
      status: dbOk ? 'ok' : 'degraded',
      database: dbOk,
      timestamp: new Date().toISOString(),
    },
    { status: dbOk ? 200 : 503 },
  );
}
