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
  getDomainById,
  updateDomain,
  updateDomainSchema,
} from '@/lib/server/services/domain-service';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    await requireAdminSession(req);
    const { id } = await context.params;
    const domain = await getDomainById(id);
    return ok(domain);
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    assertSameOrigin(req);
    const session = await requireAdminSession(req);
    const { id } = await context.params;
    const body = await req.json().catch(() => null);
    const parsed = updateDomainSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '域名更新参数无效');
    }

    const updated = await updateDomain(id, parsed.data, {
      id: session.user.id,
      email: session.user.email,
      ipAddress: getClientIp(req),
    });
    return ok(updated);
  } catch (err) {
    return handleRouteError(err);
  }
}
