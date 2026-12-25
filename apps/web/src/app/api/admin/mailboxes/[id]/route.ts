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
  deleteMailbox,
  deleteMailboxSchema,
  getMailboxById,
  updateMailbox,
  updateMailboxSchema,
} from '@/lib/server/services/mailbox-service';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    await requireAdminSession(req);
    const { id } = await context.params;
    const mailbox = await getMailboxById(id);
    return ok(mailbox);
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
    const parsed = updateMailboxSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '更新参数无效');
    }

    const result = await updateMailbox(id, parsed.data, {
      id: session.user.id,
      email: session.user.email,
      ipAddress: getClientIp(req),
    });

    return ok(result.mailbox, {
      meta: result.warning ? { warning: result.warning } : undefined,
    });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    assertSameOrigin(req);
    const session = await requireAdminSession(req);
    const { id } = await context.params;
    const body = await req.json().catch(() => null);
    const parsed = deleteMailboxSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', '永久删除邮箱需携带 confirmAddress 确认邮箱地址');
    }

    const result = await deleteMailbox(id, parsed.data.confirmAddress, {
      id: session.user.id,
      email: session.user.email,
      ipAddress: getClientIp(req),
    });

    return ok(
      { deleted: true, address: result.deletedAddress },
      { meta: result.warning ? { warning: result.warning } : undefined },
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
