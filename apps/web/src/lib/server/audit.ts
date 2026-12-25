import type { DbRunner } from './db';
import { query } from './db';

export interface AuditLogInput {
  actorUserId: string | null;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
}

export async function recordAuditLog(
  input: AuditLogInput,
  db: DbRunner = { query },
): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (
       actor_user_id, actor_email, action, target_type, target_id, summary, metadata, ip_address
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [
      input.actorUserId,
      input.actorEmail,
      input.action,
      input.targetType,
      input.targetId,
      input.summary,
      JSON.stringify(input.metadata ?? {}),
      input.ipAddress ?? null,
    ],
  );
}
