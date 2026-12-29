import type { QueryResult, QueryResultRow } from 'pg';
import { describe, expect, it } from 'vitest';
import type { DnsHealthLevel, DnsRecordCheck, OutboundChannel } from '@/lib/contracts';
import { inspectPasswordAscii } from '@/lib/password-policy';
import type { DbRunner } from '@/lib/server/db';
import type { DnsResolver } from '@/lib/server/dns-inspector';
import {
  createDomain,
  createDomainSchema,
  getDomainById,
  runDomainDnsCheck,
  updateDomain,
  type DomainRow,
} from '@/lib/server/services/domain-service';
import { createMailboxSchema, updateMailboxSchema } from '@/lib/server/services/mailbox-service';
import type { StalwartClient } from '@/lib/server/stalwart';

const TOKEN_1 = '67ume4frdb4gw6k3t25vrkpnthnl3iht';
const TOKEN_2 = 'abc123def456ghi789jkl012mno345pq';
const TOKEN_3 = 'xyz987wvu654tsr321qpo098nml765kj';
const AWS_SES_DKIM_TXT =
  'p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC1234567890abcdefghijklmnopqrstuvwxyz';

function asResult<T extends QueryResultRow>(rows: T[]): QueryResult<T> {
  return {
    rows,
    command: 'SELECT',
    rowCount: rows.length,
    oid: 0,
    fields: [],
  };
}

function createMockResolver(map: {
  mx?: Record<string, Array<{ exchange: string; priority: number }>>;
  txt?: Record<string, string[][]>;
  cname?: Record<string, string[]>;
}): DnsResolver {
  return {
    async resolveMx(host) {
      const val = map.mx?.[host];
      if (!val) throw new Error('ENOTFOUND');
      return val;
    },
    async resolveTxt(host) {
      const val = map.txt?.[host];
      if (!val) throw new Error('ENOTFOUND');
      return val;
    },
    async resolveCname(host) {
      const val = map.cname?.[host];
      if (!val) throw new Error('ENOTFOUND');
      return val;
    },
  };
}

function createDomainServiceHarness(initialRows: DomainRow[] = []) {
  const domains = new Map<string, DomainRow>();
  for (const row of initialRows) {
    domains.set(row.id, { ...row });
  }
  let seq = 1;

  const stalwart: StalwartClient = {
    async healthCheck() {
      return true;
    },
    async principalExists() {
      return false;
    },
    async ensureDomain() {},
    async createMailbox() {},
    async updateMailbox() {},
    async suspendMailbox() {},
    async restoreMailbox() {},
    async deletePrincipal() {},
  };

  const db: DbRunner = {
    async query<T extends QueryResultRow>(text: string, params: unknown[] = []) {
      const sql = text.replace(/\s+/g, ' ').trim();

      if (sql.startsWith('SELECT id FROM domains WHERE name = $1')) {
        const found = Array.from(domains.values()).find((d) => d.name === params[0]);
        return asResult((found ? [{ id: found.id }] : []) as unknown as T[]);
      }

      if (sql.startsWith('INSERT INTO domains')) {
        const id = `44444444-4444-4444-8444-00000000000${seq++}`;
        const row: DomainRow = {
          id,
          name: String(params[0]),
          brand_name: String(params[1]),
          badge_color: String(params[2]),
          logo_url: (params[3] as string | null) ?? null,
          notes: String(params[4]),
          default_quota_bytes: Number(params[5]),
          default_signature_html: String(params[6]),
          outbound_channel: params[7] as OutboundChannel,
          dns_health: 'red',
          sending_enabled: false,
          dkim_selector: String(params[8]),
          dkim_selectors: JSON.parse(String(params[9])) as string[],
          dkim_public_key: String(params[10]),
          mail_from_subdomain: String(params[11]),
          expected_mx_hosts: JSON.parse(String(params[12])) as string[],
          dns_records_snapshot: JSON.parse(String(params[13])) as DnsRecordCheck[],
          last_checked_at: null,
          created_at: new Date().toISOString(),
          mailbox_count: 0,
        };
        domains.set(id, row);
        return asResult([row] as unknown as T[]);
      }

      if (sql.includes('FROM domains d') && sql.includes('WHERE d.id = $1')) {
        const row = domains.get(String(params[0]));
        return asResult((row ? [{ ...row }] : []) as unknown as T[]);
      }

      if (sql.startsWith('UPDATE domains SET dns_health = $1, sending_enabled = $2')) {
        const id = String(params[4]);
        const row = domains.get(id);
        if (row) {
          row.dns_health = params[0] as DnsHealthLevel;
          row.sending_enabled = Boolean(params[1]);
          row.dns_records_snapshot = JSON.parse(String(params[2])) as DnsRecordCheck[];
          row.last_checked_at = String(params[3]);
        }
        return asResult([] as unknown as T[]);
      }

      if (sql.startsWith('UPDATE domains SET ') && sql.includes('WHERE id =')) {
        const id = String(params[params.length - 1]);
        const row = domains.get(id);
        if (row) {
          const setClause = sql.slice('UPDATE domains SET '.length, sql.indexOf(' WHERE id ='));
          for (const assignment of setClause.split(',').map((s) => s.trim())) {
            const match = /^(\w+)\s*=\s*\$(\d+)(?:::jsonb)?$/.exec(assignment);
            if (!match) continue;
            const col = match[1]!;
            const val = params[Number(match[2]) - 1];
            if (col === 'brand_name') row.brand_name = String(val);
            if (col === 'outbound_channel') row.outbound_channel = val as OutboundChannel;
            if (col === 'dkim_selector') row.dkim_selector = String(val);
            if (col === 'dkim_selectors') row.dkim_selectors = JSON.parse(String(val)) as string[];
            if (col === 'mail_from_subdomain') row.mail_from_subdomain = String(val);
            if (col === 'dns_records_snapshot')
              row.dns_records_snapshot = JSON.parse(String(val)) as DnsRecordCheck[];
            if (col === 'dns_health') row.dns_health = val as DnsHealthLevel;
            if (col === 'sending_enabled') row.sending_enabled = Boolean(val);
          }
        }
        return asResult([] as unknown as T[]);
      }

      return asResult([] as unknown as T[]);
    },
  };

  return { db, stalwart, domains };
}

describe('Domain Service: Easy DKIM Tokens, Legacy Compatibility & Yellow Sending State Machine', () => {
  const actor = {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'owner@skotor.com',
    ipAddress: '10.8.0.2',
  };

  it('defaults new aws_ses_daily domain to empty dkimSelectors and bounce MAIL FROM, and rejects placeholder s1', async () => {
    const h = createDomainServiceHarness();

    const parsed = createDomainSchema.parse({
      name: 'kblhaus.com',
      brandName: 'KBL Haus',
    });
    const created = await createDomain(parsed, actor, { db: h.db, stalwart: h.stalwart });
    expect(created.dkimSelectors).toEqual([]);
    expect(created.dkimSelector).toBe('');
    expect(created.mailFromSubdomain).toBe('bounce');
    expect(created.sendingEnabled).toBe(false);
    expect(created.records.find((r) => r.key === 'dkim')?.expectedValue).not.toContain(
      's1.dkim.amazonses.com',
    );

    // Rejects fake 's1' placeholder on aws_ses_daily
    await expect(
      updateDomain(created.id, { dkimSelectors: ['s1'] }, actor, { db: h.db }),
    ).rejects.toThrow('32 位小写字母数字');

    // Accepts 3 real Easy DKIM tokens (even when pasted as full CNAME hosts/targets)
    const updated = await updateDomain(
      created.id,
      {
        dkimSelectors: [
          `${TOKEN_1}._domainkey.kblhaus.com`,
          `${TOKEN_2}.dkim.amazonses.com`,
          TOKEN_3,
        ],
      },
      actor,
      { db: h.db },
    );
    expect(updated.dkimSelectors).toEqual([TOKEN_1, TOKEN_2, TOKEN_3]);
    expect(updated.dkimSelector).toBe(TOKEN_1);
  });

  it('preserves legacy 1-token domain (skotor.com) and custom mail_from_subdomain without mutation', async () => {
    const legacyRow: DomainRow = {
      id: '55555555-5555-4555-8555-555555555555',
      name: 'skotor.com',
      brand_name: 'Skotor',
      badge_color: 'violet',
      logo_url: null,
      notes: '',
      default_quota_bytes: 2 * 1024 * 1024 * 1024,
      default_signature_html: '',
      outbound_channel: 'aws_ses_daily',
      dns_health: 'yellow',
      sending_enabled: true,
      dkim_selector: TOKEN_1,
      dkim_selectors: null, // simulates pre-backfill / single-token legacy row
      dkim_public_key: '',
      mail_from_subdomain: 'mail', // existing non-default prefix preserved
      expected_mx_hosts: ['route1.mx.cloudflare.net'],
      dns_records_snapshot: null,
      last_checked_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      mailbox_count: 1,
    };
    const h = createDomainServiceHarness([legacyRow]);
    const loaded = await getDomainById(legacyRow.id, { db: h.db });
    expect(loaded.dkimSelectors).toEqual([TOKEN_1]);
    expect(loaded.mailFromSubdomain).toBe('mail');
  });

  it('transitions sending_enabled accurately across red -> yellow (auto-unlock), manual pause on yellow, and yellow -> red (forced lock)', async () => {
    const h = createDomainServiceHarness();
    const created = await createDomain(
      createDomainSchema.parse({
        name: 'brand-y.com',
        brandName: 'Brand Y',
        dkimSelectors: [TOKEN_1, TOKEN_2, TOKEN_3],
      }),
      actor,
      { db: h.db, stalwart: h.stalwart },
    );

    const yellowResolver = createMockResolver({
      mx: {
        'brand-y.com': [
          { exchange: 'route1.mx.cloudflare.net', priority: 10 },
          { exchange: 'route2.mx.cloudflare.net', priority: 20 },
        ],
      },
      txt: {
        'brand-y.com': [['v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all']],
        '_dmarc.brand-y.com': [['v=DMARC1; p=none;']],
        [`${TOKEN_1}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
        [`${TOKEN_2}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
        [`${TOKEN_3}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
      },
      cname: {
        [`${TOKEN_1}._domainkey.brand-y.com`]: [`${TOKEN_1}.dkim.amazonses.com`],
        [`${TOKEN_2}._domainkey.brand-y.com`]: [`${TOKEN_2}.dkim.amazonses.com`],
        [`${TOKEN_3}._domainkey.brand-y.com`]: [`${TOKEN_3}.dkim.amazonses.com`],
      },
    });

    // 1. red -> yellow auto-unlocks sending_enabled = true
    const afterYellow = await runDomainDnsCheck(created.id, actor, {
      db: h.db,
      dnsResolver: yellowResolver,
    });
    expect(afterYellow.dnsHealth).toBe('yellow');
    expect(afterYellow.sendingEnabled).toBe(true);

    // 2. Admin manually disables sending on yellow domain -> subsequent recheck preserves manual pause
    const paused = await updateDomain(created.id, { sendingEnabled: false }, actor, { db: h.db });
    expect(paused.dnsHealth).toBe('yellow');
    expect(paused.sendingEnabled).toBe(false);

    const recheckedWhilePaused = await runDomainDnsCheck(created.id, actor, {
      db: h.db,
      dnsResolver: yellowResolver,
    });
    expect(recheckedWhilePaused.dnsHealth).toBe('yellow');
    expect(recheckedWhilePaused.sendingEnabled).toBe(false);

    // 3. Admin manually re-enables sending on yellow domain -> succeeds
    const reEnabled = await updateDomain(created.id, { sendingEnabled: true }, actor, { db: h.db });
    expect(reEnabled.sendingEnabled).toBe(true);

    // 4. DNS breaks (DKIM disappears) -> yellow -> red forces sending_enabled = false
    const brokenResolver = createMockResolver({
      mx: { 'brand-y.com': [{ exchange: 'route1.mx.cloudflare.net', priority: 10 }] },
      txt: { 'brand-y.com': [['v=spf1 include:amazonses.com ~all']] },
    });
    const afterRed = await runDomainDnsCheck(created.id, actor, {
      db: h.db,
      dnsResolver: brokenResolver,
    });
    expect(afterRed.dnsHealth).toBe('red');
    expect(afterRed.sendingEnabled).toBe(false);

    // 5. Cannot manually enable sending while red, and error lists specific failing required item
    await expect(
      updateDomain(created.id, { sendingEnabled: true }, actor, { db: h.db }),
    ).rejects.toThrow('DKIM 签名公钥');
  });
});

describe('Mailbox Password Non-ASCII Detection & Schema Guard', () => {
  it('detects Chinese punctuation / non-ASCII characters and passes pure ASCII passwords', () => {
    const clean = inspectPasswordAscii('StrongPass#2026!');
    expect(clean.hasNonAscii).toBe(false);
    expect(clean.warningMessage).toBeNull();

    const chinesePunct = inspectPasswordAscii('StrongPass！2026，');
    expect(chinesePunct.hasNonAscii).toBe(true);
    expect(chinesePunct.nonAsciiChars).toEqual(['！', '，']);
    expect(chinesePunct.warningMessage).toContain('非 ASCII');
    expect(chinesePunct.warningMessage).toContain('IMAP/SMTP');
  });

  it('rejects non-ASCII passwords in createMailboxSchema and updateMailboxSchema', () => {
    const badCreate = createMailboxSchema.safeParse({
      domainId: '22222222-2222-4222-8222-222222222222',
      localPart: 'yikai',
      displayName: 'Yikai',
      password: 'Password123！@#',
    });
    expect(badCreate.success).toBe(false);

    const badUpdate = updateMailboxSchema.safeParse({
      newPassword: 'ResetPass中文123',
    });
    expect(badUpdate.success).toBe(false);

    const goodUpdate = updateMailboxSchema.safeParse({
      newPassword: 'ResetPass!2026#Ok',
    });
    expect(goodUpdate.success).toBe(true);
  });
});
