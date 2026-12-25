import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { hashPassword } from '../src/lib/server/crypto';

function loadEnvFileIfPresent(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

async function seedAdmin(): Promise<void> {
  loadEnvFileIfPresent();

  const databaseUrl = process.env.DATABASE_URL;
  const email = (process.env.BOOTSTRAP_ADMIN_EMAIL ?? '').trim().toLowerCase();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD ?? '';
  const displayName = (process.env.BOOTSTRAP_ADMIN_NAME ?? 'SpaceY Owner').trim();

  if (!databaseUrl) {
    console.error('[seed-admin] DATABASE_URL is required.');
    process.exit(1);
  }
  if (!email || !email.includes('@')) {
    console.error('[seed-admin] BOOTSTRAP_ADMIN_EMAIL must be a valid email address.');
    process.exit(1);
  }
  if (password.length < 10 || password.startsWith('REPLACE_WITH_')) {
    console.error(
      '[seed-admin] BOOTSTRAP_ADMIN_PASSWORD must be at least 10 characters and not a placeholder.',
    );
    process.exit(1);
  }

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const existing = await pool.query<{ id: string; role: string }>(
      'SELECT id, role FROM workspace_users WHERE email = $1',
      [email],
    );

    const passwordHash = hashPassword(password);

    if (existing.rows.length > 0) {
      if (process.env.BOOTSTRAP_RESET_PASSWORD === 'true') {
        await pool.query(
          `UPDATE workspace_users
           SET password_hash = $1, is_active = TRUE, failed_login_attempts = 0, locked_until = NULL, updated_at = NOW()
           WHERE email = $2`,
          [passwordHash, email],
        );
        console.log(`[seed-admin] reset password for existing admin: ${email}`);
      } else {
        console.log(`[seed-admin] admin already exists (skipping): ${email}`);
      }
      return;
    }

    const res = await pool.query<{ id: string }>(
      `INSERT INTO workspace_users (email, display_name, password_hash, role, is_active, mfa_enabled)
       VALUES ($1, $2, $3, 'owner', TRUE, FALSE)
       RETURNING id`,
      [email, displayName, passwordHash],
    );

    await pool.query(
      `INSERT INTO audit_logs (actor_user_id, actor_email, action, target_type, target_id, summary)
       VALUES ($1::uuid, $2, 'admin.bootstrap', 'workspace_user', $3, $4)`,
      [res.rows[0]!.id, email, String(res.rows[0]!.id), `初始化首个系统管理员账号 ${email}`],
    );

    console.log(
      `[seed-admin] created owner account: ${email} (id=${res.rows[0]!.id}). First login will require TOTP MFA enrollment.`,
    );
  } finally {
    await pool.end();
  }
}

seedAdmin().catch((err) => {
  console.error('[seed-admin] failed:', err);
  process.exit(1);
});
