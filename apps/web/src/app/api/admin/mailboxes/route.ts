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
  createMailbox,
  createMailboxSchema,
  listMailboxes,
} from '@/lib/server/services/mailbox-service';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    await requireAdminSession(req);
    const sp = req.nextUrl.searchParams;
    const domainId = sp.get('domainId') || undefined;
    const status = sp.get('status') || undefined;
    const q = sp.get('q') || undefined;
    const limit = Number(sp.get('limit') || '50');
    const offset = Number(sp.get('offset') || '0');

    const result = await listMailboxes({
      domainId,
      status,
      q,
      limit: Number.isFinite(limit) ? limit : 50,
      offset: Number.isFinite(offset) ? offset : 0,
    });

    return ok(
      { items: result.items },
      {
        meta: {
          total: result.total,
          hasMore: offset + result.items.length < result.total,
        },
      },
    );
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireAdminSession(req);
    const body = await req.json().catch(() => null);
    const parsed = createMailboxSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '邮箱参数校验失败');
    }

    const result = await createMailbox(parsed.data, {
      id: session.user.id,
      email: session.user.email,
      ipAddress: getClientIp(req),
    });

    return ok(result.mailbox, {
      status: 201,
      meta: result.warning ? { warning: result.warning } : undefined,
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
