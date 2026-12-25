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
  createDomain,
  createDomainSchema,
  listDomains,
} from '@/lib/server/services/domain-service';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    await requireAdminSession(req);
    const status = req.nextUrl.searchParams.get('status') ?? undefined;
    const q = req.nextUrl.searchParams.get('q') ?? undefined;
    const domains = await listDomains({ status, q });

    const summary = {
      total: domains.length,
      green: domains.filter((d) => d.dnsHealth === 'green').length,
      yellow: domains.filter((d) => d.dnsHealth === 'yellow').length,
      red: domains.filter((d) => d.dnsHealth === 'red').length,
      totalMailboxes: domains.reduce((acc, d) => acc + d.mailboxCount, 0),
    };

    return ok({ items: domains, summary });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireAdminSession(req);
    const body = await req.json().catch(() => null);
    const parsed = createDomainSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '域名参数校验失败');
    }

    const domain = await createDomain(parsed.data, {
      id: session.user.id,
      email: session.user.email,
      ipAddress: getClientIp(req),
    });

    return ok(domain, { status: 201 });
  } catch (err) {
    return handleRouteError(err);
  }
}
