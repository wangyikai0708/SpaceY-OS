import { cookies } from 'next/headers';
import type { NextRequest, NextResponse } from 'next/server';
import type {
  AppearanceConfig,
  CurrentUser,
  MailboxStatus,
  MailboxSummary,
  WorkspaceRole,
} from '@/lib/contracts';
import { getWorkspaceAppearance, mergeAppearanceConfig } from './appearance';
import { recordAuditLog } from './audit';
import {
  decryptSecret,
  encryptSecret,
  generateOpaqueToken,
  generateRecoveryCodes,
  hashRecoveryCode,
  sha256Hex,
  verifyPassword,
} from './crypto';
import type { DbRunner } from './db';
import { query } from './db';
import { getServerEnv } from './env';
import { AppError } from './http';
import {
  buildOtpAuthUri,
  generateQrCodeDataUrl,
  generateTotpSecret,
  verifyTotpCode,
} from './totp';

export interface DbUserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  role: WorkspaceRole;
  is_active: boolean;
  mfa_enabled: boolean;
  mfa_secret_encrypted: string | null;
  mfa_pending_secret_encrypted: string | null;
  mfa_recovery_codes: string[] | null;
  failed_login_attempts: number;
  locked_until: Date | string | null;
  appearance_override: Partial<AppearanceConfig> | null;
}

export interface SessionRecord {
  sessionId: string;
  userId: string;
  status: 'mfa_pending' | 'active';
  csrfToken: string;
  expiresAt: Date;
  user: DbUserRow;
}

const MAX_FAILED_ATTEMPTS = 5;
const BASE_LOCKOUT_SECONDS = 60;

export function isAdminRole(role: WorkspaceRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function isMfaRequiredForRole(role: WorkspaceRole): boolean {
  const env = getServerEnv();
  return env.mfaEnforceAdmin && isAdminRole(role);
}

export function setSessionCookie(res: NextResponse, rawToken: string, maxAgeSeconds?: number): void {
  const env = getServerEnv();
  res.cookies.set({
    name: env.sessionCookieName,
    value: rawToken,
    httpOnly: true,
    sameSite: 'lax',
    secure: env.cookieSecure,
    path: '/',
    maxAge: maxAgeSeconds ?? env.sessionTtlSeconds,
  });
}

export function clearSessionCookie(res: NextResponse): void {
  const env = getServerEnv();
  res.cookies.set({
    name: env.sessionCookieName,
    value: '',
    httpOnly: true,
    sameSite: 'lax',
    secure: env.cookieSecure,
    path: '/',
    maxAge: 0,
  });
}

export async function getSessionFromToken(
  rawToken: string | undefined | null,
  db: DbRunner = { query },
): Promise<SessionRecord | null> {
  if (!rawToken) return null;
  const tokenHash = sha256Hex(rawToken);

  const res = await db.query<
    DbUserRow & {
      session_id: string;
      session_status: 'mfa_pending' | 'active';
      csrf_token: string;
      expires_at: Date | string;
    }
  >(
    `SELECT
       s.id AS session_id,
       s.status AS session_status,
       s.csrf_token,
       s.expires_at,
       u.id,
       u.email,
       u.display_name,
       u.password_hash,
       u.role,
       u.is_active,
       u.mfa_enabled,
       u.mfa_secret_encrypted,
       u.mfa_pending_secret_encrypted,
       u.mfa_recovery_codes,
       u.failed_login_attempts,
       u.locked_until,
       u.appearance_override
     FROM user_sessions s
     JOIN workspace_users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
    [tokenHash],
  );

  const row = res.rows[0];
  if (!row || !row.is_active) {
    return null;
  }

  return {
    sessionId: row.session_id,
    userId: row.id,
    status: row.session_status,
    csrfToken: row.csrf_token,
    expiresAt: new Date(row.expires_at),
    user: {
      id: row.id,
      email: row.email,
      display_name: row.display_name,
      password_hash: row.password_hash,
      role: row.role,
      is_active: row.is_active,
      mfa_enabled: row.mfa_enabled,
      mfa_secret_encrypted: row.mfa_secret_encrypted,
      mfa_pending_secret_encrypted: row.mfa_pending_secret_encrypted,
      mfa_recovery_codes: row.mfa_recovery_codes,
      failed_login_attempts: row.failed_login_attempts,
      locked_until: row.locked_until,
      appearance_override: row.appearance_override,
    },
  };
}

export async function getSessionFromRequest(
  req?: NextRequest,
  db: DbRunner = { query },
): Promise<SessionRecord | null> {
  const env = getServerEnv();
  let rawToken: string | undefined;
  if (req) {
    rawToken = req.cookies.get(env.sessionCookieName)?.value;
  } else {
    const cookieStore = await cookies();
    rawToken = cookieStore.get(env.sessionCookieName)?.value;
  }
  return getSessionFromToken(rawToken, db);
}

export async function requireActiveSession(
  req?: NextRequest,
  db: DbRunner = { query },
): Promise<SessionRecord> {
  const session = await getSessionFromRequest(req, db);
  if (!session) {
    throw new AppError(401, 'UNAUTHORIZED', '请先登录工作台');
  }
  if (session.status !== 'active') {
    throw new AppError(401, 'MFA_REQUIRED', '请先完成 TOTP 双因素身份校验');
  }
  return session;
}

export async function requireAdminSession(
  req?: NextRequest,
  db: DbRunner = { query },
): Promise<SessionRecord> {
  const session = await requireActiveSession(req, db);
  if (!isAdminRole(session.user.role)) {
    throw new AppError(403, 'FORBIDDEN', '该操作仅限管理员访问');
  }
  return session;
}

export async function loadCurrentUser(
  session: SessionRecord,
  db: DbRunner = { query },
): Promise<CurrentUser> {
  const workspaceAppearance = await getWorkspaceAppearance(db);
  const appearance = mergeAppearanceConfig(workspaceAppearance, session.user.appearance_override);

  const mbxRes = await db.query<{
    id: string;
    address: string;
    local_part: string;
    domain_id: string;
    domain_name: string;
    domain_brand_name?: string;
    badge_color: string;
    display_name: string;
    status: MailboxStatus;
    aliases?: string[] | null;
    can_send?: boolean;
    sending_enabled?: boolean;
    dns_health?: 'red' | 'yellow' | 'green';
    default_signature_html: string;
    domain_signature_html: string;
  }>(
    `SELECT
       m.id,
       m.address,
       m.local_part,
       m.domain_id,
       d.name AS domain_name,
       d.brand_name AS domain_brand_name,
       d.badge_color,
       m.display_name,
       m.status,
       m.aliases,
       b.can_send,
       d.sending_enabled,
       d.dns_health,
       m.default_signature_html,
       d.default_signature_html AS domain_signature_html
     FROM mailbox_bindings b
     JOIN mailboxes m ON m.id = b.mailbox_id
     JOIN domains d ON d.id = m.domain_id
     WHERE b.user_id = $1 AND m.status <> 'suspended_reject'
     ORDER BY d.name ASC, m.address ASC`,
    [session.user.id],
  );

  const authorizedMailboxes: MailboxSummary[] = mbxRes.rows.map((r) => ({
    id: r.id,
    address: r.address,
    localPart: r.local_part,
    domainId: r.domain_id,
    domainName: r.domain_name,
    domainBrandName: r.domain_brand_name ?? r.domain_name,
    badgeColor: r.badge_color,
    displayName: r.display_name,
    unreadCount: 0,
    status: r.status,
    defaultSignatureHtml: r.default_signature_html || r.domain_signature_html || '',
    aliases: Array.isArray(r.aliases) ? r.aliases : [],
    sendingEnabled: r.dns_health === 'red' ? false : (r.sending_enabled ?? true),
    canSend: (r.can_send ?? true) && r.status === 'active',
    dnsHealth: r.dns_health ?? 'green',
  }));

  return {
    id: session.user.id,
    email: session.user.email,
    displayName: session.user.display_name,
    role: session.user.role,
    mfaEnabled: session.user.mfa_enabled,
    mfaRequired: isMfaRequiredForRole(session.user.role),
    authorizedMailboxes,
    appearance,
    csrfToken: session.csrfToken,
  };
}

export interface AuthenticateResult {
  rawSessionToken: string;
  sessionTtlSeconds: number;
  nextStep: 'done' | 'mfa' | 'mfa_enroll';
  mfaRequired: boolean;
  mfaEnrolled: boolean;
  user?: CurrentUser;
}

export async function authenticateWithPassword(
  params: {
    email: string;
    password: string;
    ipAddress: string | null;
    userAgent: string | null;
  },
  db: DbRunner = { query },
): Promise<AuthenticateResult> {
  const email = params.email.trim().toLowerCase();
  const res = await db.query<DbUserRow>(
    `SELECT
       id, email, display_name, password_hash, role, is_active,
       mfa_enabled, mfa_secret_encrypted, mfa_pending_secret_encrypted,
       mfa_recovery_codes, failed_login_attempts, locked_until, appearance_override
     FROM workspace_users
     WHERE email = $1`,
    [email],
  );

  const user = res.rows[0];
  if (!user || !user.is_active) {
    throw new AppError(401, 'UNAUTHORIZED', '邮箱或密码错误，请检查后重试');
  }

  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    const remainingSec = Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 1000);
    throw new AppError(
      429,
      'RATE_LIMITED',
      `连续登录失败次数过多，请在 ${remainingSec} 秒后重试`,
      { retryAfterSeconds: remainingSec },
    );
  }

  if (!verifyPassword(params.password, user.password_hash)) {
    const nextAttempts = user.failed_login_attempts + 1;
    let lockedUntil: Date | null = null;
    if (nextAttempts >= MAX_FAILED_ATTEMPTS) {
      const multiplier = Math.min(16, 2 ** (nextAttempts - MAX_FAILED_ATTEMPTS));
      lockedUntil = new Date(Date.now() + BASE_LOCKOUT_SECONDS * multiplier * 1000);
    }
    await db.query(
      `UPDATE workspace_users
       SET failed_login_attempts = $1, locked_until = $2, updated_at = NOW()
       WHERE id = $3`,
      [nextAttempts, lockedUntil, user.id],
    );
    await recordAuditLog(
      {
        actorUserId: user.id,
        actorEmail: user.email,
        action: 'auth.login_failed',
        targetType: 'workspace_user',
        targetId: user.id,
        summary: `登录密码校验失败（第 ${nextAttempts} 次）`,
        ipAddress: params.ipAddress,
      },
      db,
    );
    throw new AppError(401, 'UNAUTHORIZED', '邮箱或密码错误，请检查后重试');
  }

  // Reset failed attempt counters
  if (user.failed_login_attempts > 0 || user.locked_until) {
    await db.query(
      `UPDATE workspace_users
       SET failed_login_attempts = 0, locked_until = NULL, updated_at = NOW()
       WHERE id = $1`,
      [user.id],
    );
  }

  const env = getServerEnv();
  const mfaRequired = isMfaRequiredForRole(user.role) || user.mfa_enabled;
  const sessionStatus: 'mfa_pending' | 'active' = mfaRequired ? 'mfa_pending' : 'active';
  const ttlSeconds = sessionStatus === 'mfa_pending' ? 600 : env.sessionTtlSeconds;

  const rawSessionToken = generateOpaqueToken(32);
  const tokenHash = sha256Hex(rawSessionToken);
  const csrfToken = generateOpaqueToken(24);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

  const sessionRes = await db.query<{ id: string }>(
    `INSERT INTO user_sessions (user_id, token_hash, status, csrf_token, ip_address, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [user.id, tokenHash, sessionStatus, csrfToken, params.ipAddress, params.userAgent, expiresAt],
  );

  await recordAuditLog(
    {
      actorUserId: user.id,
      actorEmail: user.email,
      action: sessionStatus === 'active' ? 'auth.login_success' : 'auth.login_mfa_challenge',
      targetType: 'workspace_user',
      targetId: user.id,
      summary:
        sessionStatus === 'active'
          ? `用户 ${user.email} 登录成功`
          : `用户 ${user.email} 密码校验通过，等待 TOTP MFA 验证`,
      ipAddress: params.ipAddress,
    },
    db,
  );

  if (sessionStatus === 'mfa_pending') {
    return {
      rawSessionToken,
      sessionTtlSeconds: ttlSeconds,
      nextStep: user.mfa_enabled ? 'mfa' : 'mfa_enroll',
      mfaRequired: true,
      mfaEnrolled: user.mfa_enabled,
    };
  }

  const currentUser = await loadCurrentUser(
    {
      sessionId: sessionRes.rows[0]!.id,
      userId: user.id,
      status: 'active',
      csrfToken,
      expiresAt,
      user,
    },
    db,
  );

  return {
    rawSessionToken,
    sessionTtlSeconds: ttlSeconds,
    nextStep: 'done',
    mfaRequired: false,
    mfaEnrolled: user.mfa_enabled,
    user: currentUser,
  };
}

export async function beginMfaEnrollment(
  session: SessionRecord,
  ipAddress: string | null,
  db: DbRunner = { query },
): Promise<{
  secret: string;
  otpauthUri: string;
  qrCodeDataUrl: string;
  recoveryCodes: string[];
}> {
  const env = getServerEnv();
  const secret = generateTotpSecret(20);
  const encryptedPending = encryptSecret(secret, env.sessionSecret);
  const recoveryCodes = generateRecoveryCodes(8);
  const hashedRecoveryCodes = recoveryCodes.map((code) => hashRecoveryCode(code, env.sessionSecret));

  await db.query(
    `UPDATE workspace_users
     SET mfa_pending_secret_encrypted = $1,
         mfa_recovery_codes = $2::jsonb,
         updated_at = NOW()
     WHERE id = $3`,
    [encryptedPending, JSON.stringify(hashedRecoveryCodes), session.user.id],
  );

  const otpauthUri = buildOtpAuthUri({
    issuer: env.mfaIssuer,
    accountName: session.user.email,
    secret,
  });
  const qrCodeDataUrl = await generateQrCodeDataUrl(otpauthUri);

  await recordAuditLog(
    {
      actorUserId: session.user.id,
      actorEmail: session.user.email,
      action: 'auth.mfa_enroll_started',
      targetType: 'workspace_user',
      targetId: session.user.id,
      summary: `用户 ${session.user.email} 发起 TOTP MFA 绑定`,
      ipAddress,
    },
    db,
  );

  return { secret, otpauthUri, qrCodeDataUrl, recoveryCodes };
}

export async function verifyMfaAndUpgradeSession(
  params: {
    session: SessionRecord;
    code: string;
    ipAddress: string | null;
    timestampMs?: number;
  },
  db: DbRunner = { query },
): Promise<{ user: CurrentUser; sessionTtlSeconds: number; usedRecoveryCode: boolean }> {
  const env = getServerEnv();
  const { session, code } = params;
  const trimmed = code.trim();

  const isEnrollmentConfirmation =
    Boolean(session.user.mfa_pending_secret_encrypted) &&
    (!session.user.mfa_enabled || session.status === 'active');

  const secretCipher = isEnrollmentConfirmation
    ? session.user.mfa_pending_secret_encrypted
    : session.user.mfa_secret_encrypted;

  if (!secretCipher) {
    throw new AppError(400, 'VALIDATION_ERROR', '尚未生成 TOTP 密钥，请先完成绑定初始化');
  }

  let verified = false;
  let usedRecoveryCode = false;

  const secret = decryptSecret(secretCipher, env.sessionSecret);
  if (verifyTotpCode(secret, trimmed, { timestampMs: params.timestampMs })) {
    verified = true;
  } else if (!isEnrollmentConfirmation && Array.isArray(session.user.mfa_recovery_codes)) {
    const candidateHash = hashRecoveryCode(trimmed, env.sessionSecret);
    const remaining = session.user.mfa_recovery_codes.filter((h) => h !== candidateHash);
    if (remaining.length < session.user.mfa_recovery_codes.length) {
      verified = true;
      usedRecoveryCode = true;
      await db.query(
        `UPDATE workspace_users
         SET mfa_recovery_codes = $1::jsonb, updated_at = NOW()
         WHERE id = $2`,
        [JSON.stringify(remaining), session.user.id],
      );
    }
  }

  if (!verified) {
    await recordAuditLog(
      {
        actorUserId: session.user.id,
        actorEmail: session.user.email,
        action: 'auth.mfa_verify_failed',
        targetType: 'workspace_user',
        targetId: session.user.id,
        summary: `用户 ${session.user.email} TOTP MFA 验证码校验失败`,
        ipAddress: params.ipAddress,
      },
      db,
    );
    throw new AppError(401, 'UNAUTHORIZED', '验证码无效或已过期，请核对认证器时间后重试');
  }

  if (isEnrollmentConfirmation) {
    await db.query(
      `UPDATE workspace_users
       SET mfa_enabled = TRUE,
           mfa_secret_encrypted = mfa_pending_secret_encrypted,
           mfa_pending_secret_encrypted = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [session.user.id],
    );
    session.user.mfa_enabled = true;
    session.user.mfa_secret_encrypted = secretCipher;
    session.user.mfa_pending_secret_encrypted = null;
  }

  const expiresAt = new Date(Date.now() + env.sessionTtlSeconds * 1000);
  await db.query(
    `UPDATE user_sessions
     SET status = 'active', expires_at = $1, last_seen_at = NOW()
     WHERE id = $2`,
    [expiresAt, session.sessionId],
  );

  await recordAuditLog(
    {
      actorUserId: session.user.id,
      actorEmail: session.user.email,
      action: isEnrollmentConfirmation ? 'auth.mfa_enrolled' : 'auth.mfa_verified',
      targetType: 'workspace_user',
      targetId: session.user.id,
      summary: isEnrollmentConfirmation
        ? `用户 ${session.user.email} 已完成 TOTP MFA 绑定并激活会话`
        : usedRecoveryCode
          ? `用户 ${session.user.email} 使用一次性恢复码通过 MFA 校验`
          : `用户 ${session.user.email} 通过 TOTP MFA 校验`,
      ipAddress: params.ipAddress,
    },
    db,
  );

  session.status = 'active';
  session.expiresAt = expiresAt;
  const user = await loadCurrentUser(session, db);

  return { user, sessionTtlSeconds: env.sessionTtlSeconds, usedRecoveryCode };
}

export async function destroySession(
  rawToken: string | undefined,
  db: DbRunner = { query },
): Promise<void> {
  if (!rawToken) return;
  const tokenHash = sha256Hex(rawToken);
  await db.query('DELETE FROM user_sessions WHERE token_hash = $1', [tokenHash]);
}
