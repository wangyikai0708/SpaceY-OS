import type { QueryResult, QueryResultRow } from 'pg';
import { describe, expect, it } from 'vitest';
import type { MailboxStatus, SpoolerSyncStatus } from '@/lib/contracts';
import type { DbRunner } from '@/lib/server/db';
import {
  createMailbox,
  deleteMailbox,
  reconcileSpoolerWhitelist,
  restoreMailbox,
  suspendMailbox,
  updateMailbox,
} from '@/lib/server/services/mailbox-service';
import {
  EdgeSpoolerError,
  HttpSpoolerClient,
  type SpoolerClient,
  type SpoolerWhitelistEntry,
} from '@/lib/server/spooler';
import { HttpStalwartClient, type StalwartClient } from '@/lib/server/stalwart';

function asResult<T extends QueryResultRow>(rows: T[]): QueryResult<T> {
  return {
    rows,
    command: 'SELECT',
    rowCount: rows.length,
    oid: 0,
    fields: [],
  };
}

describe('HTTP Stalwart v0.15 & Edge Spooler Clients', () => {
  it('handles Stalwart v0.15 HTTP 200 {"error":"notFound"} quirk accurately', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({ url, method, auth: headers.get('authorization') });

      if (method === 'GET' && url.endsWith('/api/principal/missing%40skotor.com')) {
        return new Response(JSON.stringify({ error: 'notFound' }), { status: 200 });
      }
      if (method === 'GET' && url.endsWith('/api/principal/hi%40skotor.com')) {
        return new Response(JSON.stringify({ data: { name: 'hi@skotor.com' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: null }), { status: 200 });
    };

    const client = new HttpStalwartClient({
      baseUrl: 'http://stalwart:8080',
      adminUser: 'admin',
      adminPassword: 'secret',
      fetchFn: mockFetch,
    });

    expect(await client.principalExists('missing@skotor.com')).toBe(false);
    expect(await client.principalExists('hi@skotor.com')).toBe(true);
    expect(calls[0]?.auth).toBe(`Basic ${Buffer.from('admin:secret').toString('base64')}`);
  });

  it('calls Edge Spooler Admin API with Bearer token and parses queue stats', async () => {
    let seenAuth = '';
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenAuth = new Headers(init?.headers).get('authorization') ?? '';
      if (url.endsWith('/api/v1/queue/stats')) {
        return new Response(
          JSON.stringify({
            data: {
              pendingCount: 2,
              deliveringCount: 0,
              retryCount: 1,
              deadCount: 0,
              deliveredTotal: 42,
              queuedTotal: 3,
              oldestPendingAgeSeconds: 120,
              backlogThresholdSeconds: 900,
              backlogAlertActive: false,
              uptimeSeconds: 3600,
              memoryRssBytes: 38 * 1024 * 1024,
              heapUsedBytes: 12 * 1024 * 1024,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'bad token' } }), {
        status: 401,
      });
    };

    const spooler = new HttpSpoolerClient({
      baseUrl: 'http://10.8.0.1:8086',
      adminToken: 'tok-123',
      fetchFn: mockFetch,
    });

    const stats = await spooler.getQueueStats();
    expect(seenAuth).toBe('Bearer tok-123');
    expect(stats.deliveredTotal).toBe(42);
    expect(stats.retryCount).toBe(1);
  });
});

describe('Mailbox + Stalwart + Edge Spooler Coordination, Rollback & Reconciliation', () => {
  const actor = {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'owner@skotor.com',
    ipAddress: '10.8.0.2',
  };
  const domainId = '22222222-2222-4222-8222-222222222222';

  function createHarness(opts?: { failDbInsert?: boolean; spoolerDown?: boolean }) {
    const stalwartPrincipals = new Set<string>();
    const stalwartSuspended = new Map<string, 'reject' | 'archive'>();
    const deletedFromStalwart: string[] = [];

    const spoolerMap = new Map<string, MailboxStatus>();
    let spoolerVersion = 1;
    let spoolerDown = Boolean(opts?.spoolerDown);

    interface StoredMbx {
      id: string;
      domain_id: string;
      domain_name: string;
      domain_badge_color: string;
      local_part: string;
      address: string;
      display_name: string;
      aliases: string[];
      quota_bytes: number;
      used_bytes: number;
      status: MailboxStatus;
      archive_forward_to: string | null;
      spooler_sync_status: SpoolerSyncStatus;
      spooler_last_error: string | null;
      spooler_synced_at: string | null;
      daily_send_limit: number;
      default_signature_html: string;
      stalwart_principal_name: string;
      suspended_at: string | null;
      created_at: string;
      bound_user_ids: string[];
    }

    const mailboxes = new Map<string, StoredMbx>();
    let seq = 1;

    const stalwart: StalwartClient = {
      async healthCheck() {
        return true;
      },
      async principalExists(name) {
        return stalwartPrincipals.has(name);
      },
      async ensureDomain(domain) {
        stalwartPrincipals.add(domain);
      },
      async createMailbox(input) {
        stalwartPrincipals.add(input.address);
      },
      async updateMailbox() {},
      async suspendMailbox(name, strategy) {
        stalwartSuspended.set(name, strategy);
      },
      async restoreMailbox(name) {
        stalwartSuspended.delete(name);
      },
      async deletePrincipal(name) {
        stalwartPrincipals.delete(name);
        deletedFromStalwart.push(name);
      },
    };

    const spooler: SpoolerClient = {
      async getWhitelist() {
        if (spoolerDown) throw new EdgeSpoolerError('WireGuard tunnel unreachable');
        return {
          version: spoolerVersion,
          count: spoolerMap.size,
          recipients: Array.from(spoolerMap.entries()).map(([address, status]) => ({
            address,
            domain: address.split('@')[1] ?? '',
            status,
            updatedAt: Math.floor(Date.now() / 1000),
          })),
        };
      },
      async replaceWhitelist(entries: SpoolerWhitelistEntry[]) {
        if (spoolerDown) throw new EdgeSpoolerError('WireGuard tunnel unreachable');
        spoolerMap.clear();
        for (const e of entries) spoolerMap.set(e.address, e.status);
        spoolerVersion += 1;
        return { version: spoolerVersion, count: spoolerMap.size };
      },
      async upsertEntries(entries: SpoolerWhitelistEntry[]) {
        if (spoolerDown) throw new EdgeSpoolerError('WireGuard tunnel unreachable');
        for (const e of entries) spoolerMap.set(e.address, e.status);
        spoolerVersion += 1;
        return { version: spoolerVersion, upserted: entries };
      },
      async deleteEntries(addresses: string[]) {
        if (spoolerDown) throw new EdgeSpoolerError('WireGuard tunnel unreachable');
        for (const a of addresses) spoolerMap.delete(a);
        spoolerVersion += 1;
        return { version: spoolerVersion, deleted: addresses };
      },
      async getQueueStats() {
        if (spoolerDown) throw new EdgeSpoolerError('WireGuard tunnel unreachable');
        return {
          pendingCount: 0,
          deliveringCount: 0,
          retryCount: 0,
          deadCount: 0,
          deliveredTotal: 10,
          queuedTotal: 0,
          oldestPendingAgeSeconds: null,
          backlogThresholdSeconds: 900,
          backlogAlertActive: false,
          uptimeSeconds: 100,
          memoryRssBytes: 30_000_000,
          heapUsedBytes: 10_000_000,
        };
      },
      async flushQueue() {
        return { expedited: 0 };
      },
    };

    const db: DbRunner = {
      async query<T extends QueryResultRow>(text: string, params: unknown[] = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        if (sql.startsWith('SELECT id, name, brand_name, default_quota_bytes FROM domains')) {
          return asResult(
            (params[0] === domainId
              ? [
                  {
                    id: domainId,
                    name: 'skotor.com',
                    brand_name: 'Skotor',
                    default_quota_bytes: 2 * 1024 * 1024 * 1024,
                  },
                ]
              : []) as unknown as T[],
          );
        }
        if (sql.startsWith('SELECT id FROM mailboxes WHERE address')) {
          const found = Array.from(mailboxes.values()).find((m) => m.address === params[0]);
          return asResult((found ? [{ id: found.id }] : []) as unknown as T[]);
        }
        if (sql.startsWith('INSERT INTO mailboxes')) {
          if (opts?.failDbInsert) {
            throw new Error('simulated_pg_disk_full');
          }
          const id = `33333333-3333-4333-8333-00000000000${seq++}`;
          mailboxes.set(id, {
            id,
            domain_id: String(params[0]),
            domain_name: 'skotor.com',
            domain_badge_color: 'violet',
            local_part: String(params[1]),
            address: String(params[2]),
            display_name: String(params[3]),
            aliases: JSON.parse(String(params[4])) as string[],
            quota_bytes: Number(params[5]),
            used_bytes: 0,
            status: 'active',
            archive_forward_to: null,
            spooler_sync_status: 'pending',
            spooler_last_error: null,
            spooler_synced_at: null,
            daily_send_limit: Number(params[6]),
            default_signature_html: String(params[7]),
            stalwart_principal_name: String(params[2]),
            suspended_at: null,
            created_at: new Date().toISOString(),
            bound_user_ids: [],
          });
          return asResult([{ id }] as unknown as T[]);
        }
        if (sql.startsWith('INSERT INTO mailbox_bindings')) {
          const mbx = mailboxes.get(String(params[0]));
          if (mbx && !mbx.bound_user_ids.includes(String(params[1]))) {
            mbx.bound_user_ids.push(String(params[1]));
          }
          return asResult([] as unknown as T[]);
        }
        if (sql.startsWith('DELETE FROM mailbox_bindings')) {
          const mbx = mailboxes.get(String(params[0]));
          if (mbx) mbx.bound_user_ids = [];
          return asResult([] as unknown as T[]);
        }
        if (sql.includes("SET spooler_sync_status = 'synced'") && sql.includes('WHERE id = $1')) {
          const mbx = mailboxes.get(String(params[0]));
          if (mbx) {
            mbx.spooler_sync_status = 'synced';
            mbx.spooler_last_error = null;
            mbx.spooler_synced_at = new Date().toISOString();
          }
          return asResult([] as unknown as T[]);
        }
        if (sql.includes("SET spooler_sync_status = 'synced'") && !sql.includes('WHERE')) {
          for (const mbx of mailboxes.values()) {
            mbx.spooler_sync_status = 'synced';
            mbx.spooler_last_error = null;
            mbx.spooler_synced_at = new Date().toISOString();
          }
          return asResult([] as unknown as T[]);
        }
        if (sql.includes("SET spooler_sync_status = 'pending'")) {
          const mbx = mailboxes.get(String(params[1]));
          if (mbx) {
            mbx.spooler_sync_status = 'pending';
            mbx.spooler_last_error = String(params[0]);
          }
          return asResult([] as unknown as T[]);
        }
        if (sql.startsWith('UPDATE mailboxes SET status = $1')) {
          const mbx = mailboxes.get(String(params[2]));
          if (mbx) {
            mbx.status = params[0] as MailboxStatus;
            mbx.archive_forward_to = (params[1] as string | null) ?? null;
            mbx.suspended_at = new Date().toISOString();
          }
          return asResult([] as unknown as T[]);
        }
        if (sql.startsWith("UPDATE mailboxes SET status = 'active'")) {
          const mbx = mailboxes.get(String(params[0]));
          if (mbx) {
            mbx.status = 'active';
            mbx.archive_forward_to = null;
            mbx.suspended_at = null;
          }
          return asResult([] as unknown as T[]);
        }
        if (sql.startsWith('UPDATE mailboxes SET ') && sql.includes('WHERE id =')) {
          const id = String(params[params.length - 1]);
          const mbx = mailboxes.get(id);
          if (mbx) {
            const setClause = sql.slice('UPDATE mailboxes SET '.length, sql.indexOf(' WHERE id ='));
            const assignments = setClause.split(',').map((s) => s.trim());
            for (const a of assignments) {
              const m = /^(\w+)\s*=\s*\$(\d+)$/.exec(a);
              if (!m) continue;
              const col = m[1]!;
              const val = params[Number(m[2]) - 1];
              if (col === 'display_name') mbx.display_name = String(val);
              if (col === 'quota_bytes') mbx.quota_bytes = Number(val);
              if (col === 'aliases') mbx.aliases = JSON.parse(String(val)) as string[];
              if (col === 'daily_send_limit') mbx.daily_send_limit = Number(val);
            }
          }
          return asResult([] as unknown as T[]);
        }
        if (sql.startsWith('DELETE FROM mailboxes WHERE id = $1')) {
          mailboxes.delete(String(params[0]));
          return asResult([] as unknown as T[]);
        }
        if (sql.startsWith('SELECT id, address, aliases, status FROM mailboxes')) {
          return asResult(
            Array.from(mailboxes.values()).map((m) => ({
              id: m.id,
              address: m.address,
              aliases: m.aliases,
              status: m.status,
            })) as unknown as T[],
          );
        }
        if (sql.includes('FROM mailboxes m') && sql.includes('WHERE m.id = $1')) {
          const mbx = mailboxes.get(String(params[0]));
          return asResult((mbx ? [mbx] : []) as unknown as T[]);
        }
        return asResult([] as unknown as T[]);
      },
    };

    return {
      db,
      stalwart,
      spooler,
      stalwartPrincipals,
      stalwartSuspended,
      deletedFromStalwart,
      spoolerMap,
      setSpoolerDown: (down: boolean) => {
        spoolerDown = down;
      },
    };
  }

  it('rolls back Stalwart principal if PostgreSQL persistence fails during mailbox creation', async () => {
    const h = createHarness({ failDbInsert: true });

    await expect(
      createMailbox(
        {
          domainId,
          localPart: 'ops',
          displayName: 'Ops',
          password: 'StrongPassword#123',
          aliases: ['alerts'],
          dailySendLimit: 200,
          boundUserIds: [],
          defaultSignatureHtml: '',
        },
        actor,
        { db: h.db, stalwart: h.stalwart, spooler: h.spooler },
      ),
    ).rejects.toThrow('simulated_pg_disk_full');

    // Compensating rollback deleted the newly provisioned Stalwart mailbox
    expect(h.deletedFromStalwart).toContain('ops@skotor.com');
    expect(h.stalwartPrincipals.has('ops@skotor.com')).toBe(false);
    expect(h.spoolerMap.size).toBe(0);
  });

  it('degrades gracefully to pending when Edge Spooler is down and heals via full reconciliation', async () => {
    const h = createHarness({ spoolerDown: true });

    const created = await createMailbox(
      {
        domainId,
        localPart: 'hi',
        displayName: 'Hi Skotor',
        password: 'StrongPassword#123',
        aliases: ['hello', 'info@skotor.com'],
        dailySendLimit: 200,
        boundUserIds: [],
        defaultSignatureHtml: '',
      },
      actor,
      { db: h.db, stalwart: h.stalwart, spooler: h.spooler },
    );

    expect(created.mailbox.address).toBe('hi@skotor.com');
    expect(created.mailbox.aliases).toEqual(['hello@skotor.com', 'info@skotor.com']);
    expect(created.mailbox.spoolerSyncStatus).toBe('pending');
    expect(created.warning).toContain('待同步');

    // WireGuard recovers -> manual full reconciliation pushes all 3 addresses atomically
    h.setSpoolerDown(false);
    const report = await reconcileSpoolerWhitelist(actor, {
      db: h.db,
      stalwart: h.stalwart,
      spooler: h.spooler,
    });
    expect(report.syncedMailboxes).toBe(1);
    expect(report.syncedAddresses).toBe(3);
    expect(h.spoolerMap.get('hi@skotor.com')).toBe('active');
    expect(h.spoolerMap.get('hello@skotor.com')).toBe('active');
    expect(h.spoolerMap.get('info@skotor.com')).toBe('active');
  });

  it('syncs alias diffs, dual suspend strategies, restore, and delete with confirmation guard', async () => {
    const h = createHarness();
    const deps = { db: h.db, stalwart: h.stalwart, spooler: h.spooler };

    const { mailbox } = await createMailbox(
      {
        domainId,
        localPart: 'support',
        displayName: 'Support',
        password: 'StrongPassword#123',
        aliases: ['help', 'old-alias'],
        dailySendLimit: 200,
        boundUserIds: [],
        defaultSignatureHtml: '',
      },
      actor,
      deps,
    );
    expect(h.spoolerMap.get('help@skotor.com')).toBe('active');
    expect(h.spoolerMap.get('old-alias@skotor.com')).toBe('active');

    // Update aliases: remove old-alias, add care
    const updated = await updateMailbox(
      mailbox.id,
      { aliases: ['help', 'care'] },
      actor,
      deps,
    );
    expect(updated.mailbox.aliases).toEqual(['help@skotor.com', 'care@skotor.com']);
    expect(h.spoolerMap.has('old-alias@skotor.com')).toBe(false);
    expect(h.spoolerMap.get('care@skotor.com')).toBe('active');

    // Suspend strategy A: reject (550)
    const rejected = await suspendMailbox(mailbox.id, { strategy: 'reject' }, actor, deps);
    expect(rejected.mailbox.status).toBe('suspended_reject');
    expect(h.stalwartSuspended.get('support@skotor.com')).toBe('reject');
    expect(h.spoolerMap.get('support@skotor.com')).toBe('suspended_reject');
    expect(h.spoolerMap.get('care@skotor.com')).toBe('suspended_reject');

    // Restore back to active
    const restored = await restoreMailbox(mailbox.id, actor, deps);
    expect(restored.mailbox.status).toBe('active');
    expect(h.stalwartSuspended.has('support@skotor.com')).toBe(false);
    expect(h.spoolerMap.get('support@skotor.com')).toBe('active');

    // Suspend strategy B: archive with forward
    const archived = await suspendMailbox(
      mailbox.id,
      { strategy: 'archive', archiveForwardTo: 'owner@skotor.com' },
      actor,
      deps,
    );
    expect(archived.mailbox.status).toBe('suspended_archive');
    expect(archived.mailbox.archiveForwardTo).toBe('owner@skotor.com');
    expect(h.spoolerMap.get('support@skotor.com')).toBe('suspended_archive');

    // Delete requires exact confirmAddress
    await expect(deleteMailbox(mailbox.id, 'wrong@skotor.com', actor, deps)).rejects.toThrow(
      '确认邮箱地址不匹配',
    );
    await deleteMailbox(mailbox.id, 'support@skotor.com', actor, deps);
    expect(h.spoolerMap.has('support@skotor.com')).toBe(false);
    expect(h.spoolerMap.has('care@skotor.com')).toBe(false);
    expect(h.deletedFromStalwart).toContain('support@skotor.com');
  });
});
