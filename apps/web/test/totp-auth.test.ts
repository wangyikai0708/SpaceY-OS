import type { QueryResult, QueryResultRow } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  authenticateWithPassword,
  beginMfaEnrollment,
  verifyMfaAndUpgradeSession,
  type DbUserRow,
} from '@/lib/server/auth';
import {
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  hashPassword,
  hashRecoveryCode,
  verifyPassword,
} from '@/lib/server/crypto';
import type { DbRunner } from '@/lib/server/db';
import {
  base32Decode,
  base32Encode,
  buildOtpAuthUri,
  generateTotpCode,
  generateTotpSecret,
  verifyTotpCode,
} from '@/lib/server/totp';

function asResult<T extends QueryResultRow>(rows: T[]): QueryResult<T> {
  return {
    rows,
    command: 'SELECT',
    rowCount: rows.length,
    oid: 0,
    fields: [],
  };
}

describe('Crypto & RFC 6238 TOTP primitives', () => {
  it('hashes and verifies passwords with scrypt + random salt', () => {
    const hash1 = hashPassword('SpaceY#SuperSecret123');
    const hash2 = hashPassword('SpaceY#SuperSecret123');
    expect(hash1).not.toBe(hash2);
    expect(verifyPassword('SpaceY#SuperSecret123', hash1)).toBe(true);
    expect(verifyPassword('WrongPassword123', hash1)).toBe(false);
  });

  it('encrypts and decrypts TOTP secrets via AES-256-GCM', () => {
    const master = 'test-master-secret-at-least-32-chars-long';
    const rawSecret = generateTotpSecret(20);
    const cipher = encryptSecret(rawSecret, master);
    expect(cipher.startsWith('v1:')).toBe(true);
    expect(cipher).not.toContain(rawSecret);
    expect(decryptSecret(cipher, master)).toBe(rawSecret);
    expect(() => decryptSecret(cipher, 'wrong-master-secret-32-bytes-long')).toThrow();
  });

  it('encodes/decodes Base32 and verifies TOTP codes with +-1 step clock skew', () => {
    const buf = Buffer.from('12345678901234567890', 'ascii');
    const b32 = base32Encode(buf);
    expect(b32).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(b32).toString('ascii')).toBe('12345678901234567890');

    // RFC 6238 test vector at T=59s (counter=1) for 6 digits => 287082
    const rfcCode = generateTotpCode(b32, 59_000, 30, 6);
    expect(rfcCode).toBe('287082');

    const now = 1_700_000_000_000;
    const currentCode = generateTotpCode(b32, now);
    const prevStepCode = generateTotpCode(b32, now - 30_000);
    const farPastCode = generateTotpCode(b32, now - 120_000);

    expect(verifyTotpCode(b32, currentCode, { timestampMs: now })).toBe(true);
    expect(verifyTotpCode(b32, prevStepCode, { timestampMs: now, window: 1 })).toBe(true);
    expect(verifyTotpCode(b32, farPastCode, { timestampMs: now, window: 1 })).toBe(false);
    expect(verifyTotpCode(b32, 'abcdef', { timestampMs: now })).toBe(false);

    const uri = buildOtpAuthUri({
      issuer: 'SpaceY Mail',
      accountName: 'owner@skotor.com',
      secret: b32,
    });
    expect(uri).toContain('otpauth://totp/');
    expect(uri).toContain(`secret=${b32}`);
  });

  it('generates formatted single-use recovery codes with stable normalized hashing', () => {
    const codes = generateRecoveryCodes(8);
    expect(codes).toHaveLength(8);
    for (const c of codes) {
      expect(c).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    }
    const h1 = hashRecoveryCode(codes[0]!, 'pepper');
    const h2 = hashRecoveryCode(codes[0]!.replace('-', '').toLowerCase(), 'pepper');
    expect(h1).toBe(h2);
  });
});

describe('Admin Login + TOTP MFA Enrollment & Verification Flow', () => {
  it('enforces MFA enrollment on first admin login, verifies TOTP, and upgrades session to active', async () => {
    const userState: DbUserRow = {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'owner@skotor.com',
      display_name: 'SpaceY Owner',
      password_hash: hashPassword('OwnerPass#2026!'),
      role: 'owner',
      is_active: true,
      mfa_enabled: false,
      mfa_secret_encrypted: null,
      mfa_pending_secret_encrypted: null,
      mfa_recovery_codes: [],
      failed_login_attempts: 0,
      locked_until: null,
      appearance_override: null,
    };

    const sessions = new Map<string, { id: string; status: 'mfa_pending' | 'active'; csrf_token: string }>();
    const audits: string[] = [];

    const mockDb: DbRunner = {
      async query<T extends QueryResultRow>(text: string, params: unknown[] = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        if (sql.startsWith('SELECT id, email, display_name, password_hash')) {
          return asResult((params[0] === userState.email ? [userState] : []) as unknown as T[]);
        }
        if (sql.startsWith('INSERT INTO user_sessions')) {
          const id = 'sess-1';
          sessions.set(id, {
            id,
            status: params[2] as 'mfa_pending' | 'active',
            csrf_token: String(params[3]),
          });
          return asResult([{ id }] as unknown as T[]);
        }
        if (sql.startsWith('INSERT INTO audit_logs')) {
          audits.push(String(params[2]));
          return asResult([] as unknown as T[]);
        }
        if (sql.includes('SET mfa_pending_secret_encrypted')) {
          userState.mfa_pending_secret_encrypted = String(params[0]);
          userState.mfa_recovery_codes = JSON.parse(String(params[1])) as string[];
          return asResult([] as unknown as T[]);
        }
        if (sql.includes('SET mfa_enabled = TRUE')) {
          userState.mfa_enabled = true;
          userState.mfa_secret_encrypted = userState.mfa_pending_secret_encrypted;
          userState.mfa_pending_secret_encrypted = null;
          return asResult([] as unknown as T[]);
        }
        if (sql.includes("UPDATE user_sessions SET status = 'active'")) {
          const s = sessions.get(String(params[1]));
          if (s) s.status = 'active';
          return asResult([] as unknown as T[]);
        }
        if (sql.includes('FROM workspace_settings')) {
          return asResult([] as unknown as T[]);
        }
        if (sql.includes('FROM mailbox_bindings')) {
          return asResult([] as unknown as T[]);
        }
        return asResult([] as unknown as T[]);
      },
    };

    // 1. Login returns mfa_enroll for owner without MFA
    const loginRes = await authenticateWithPassword(
      {
        email: 'owner@skotor.com',
        password: 'OwnerPass#2026!',
        ipAddress: '127.0.0.1',
        userAgent: 'vitest',
      },
      mockDb,
    );
    expect(loginRes.nextStep).toBe('mfa_enroll');
    expect(loginRes.mfaRequired).toBe(true);
    expect(sessions.get('sess-1')?.status).toBe('mfa_pending');

    // 2. Begin enrollment -> generates QR + recovery codes + stores encrypted pending secret
    const sessionObj = {
      sessionId: 'sess-1',
      userId: userState.id,
      status: 'mfa_pending' as const,
      csrfToken: 'csrf-1',
      expiresAt: new Date(Date.now() + 600_000),
      user: userState,
    };
    const enrollRes = await beginMfaEnrollment(sessionObj, '127.0.0.1', mockDb);
    expect(enrollRes.secret.length).toBeGreaterThanOrEqual(16);
    expect(enrollRes.qrCodeDataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(enrollRes.recoveryCodes).toHaveLength(8);
    expect(userState.mfa_pending_secret_encrypted).toBeTruthy();

    // 3. Invalid code is rejected
    await expect(
      verifyMfaAndUpgradeSession(
        {
          session: sessionObj,
          code: '000000',
          ipAddress: '127.0.0.1',
          timestampMs: 1_700_000_000_000,
        },
        mockDb,
      ),
    ).rejects.toThrow();

    // 4. Valid 6-digit TOTP confirms enrollment & activates session
    const validTotp = generateTotpCode(enrollRes.secret, 1_700_000_000_000);
    const verified = await verifyMfaAndUpgradeSession(
      {
        session: sessionObj,
        code: validTotp,
        ipAddress: '127.0.0.1',
        timestampMs: 1_700_000_000_000,
      },
      mockDb,
    );
    expect(verified.user.mfaEnabled).toBe(true);
    expect(verified.usedRecoveryCode).toBe(false);
    expect(sessions.get('sess-1')?.status).toBe('active');
    expect(audits).toContain('auth.mfa_enrolled');
  });
});
