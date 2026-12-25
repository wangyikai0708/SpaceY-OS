import { type NextRequest } from 'next/server';
import { recordAuditLog } from '@/lib/server/audit';
import { requireAdminSession } from '@/lib/server/auth';
import {
  AppError,
  assertSameOrigin,
  getClientIp,
  handleRouteError,
  ok,
} from '@/lib/server/http';
import { createSpoolerClient } from '@/lib/server/spooler';

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireAdminSession(req);
    const spooler = createSpoolerClient();

    try {
      const result = await spooler.flushQueue();
      await recordAuditLog({
        actorUserId: session.user.id,
        actorEmail: session.user.email,
        action: 'spooler.queue_flush',
        targetType: 'edge_spooler',
        targetId: 'queue',
        summary: `手动触发 Edge Spooler 重试队列唤醒（expedited=${result.expedited}）`,
        metadata: result,
        ipAddress: getClientIp(req),
      });
      return ok(result);
    } catch (err) {
      throw new AppError(
        502,
        'SPOOLER_SYNC_DEGRADED',
        `唤醒 VPS Edge Spooler 队列失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } catch (err) {
    return handleRouteError(err);
  }
}
