import { describe, expect, it } from 'vitest';
import {
  buildRecommendedDnsRecords,
  inspectDomainDns,
  type DnsResolver,
} from '@/lib/server/dns-inspector';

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

describe('Real-time DNS Green-light Inspector', () => {
  const baseSpec = {
    domain: 'brand-a.com',
    outboundChannel: 'aws_ses_daily' as const,
    expectedMxHosts: [
      'route1.mx.cloudflare.net',
      'route2.mx.cloudflare.net',
      'route3.mx.cloudflare.net',
    ],
    dkimSelector: 's1',
    mailFromSubdomain: 'mail',
    sesRegion: 'us-east-1',
  };

  it('builds 5 guided recommended DNS records', () => {
    const records = buildRecommendedDnsRecords(baseSpec);
    expect(records.map((r) => r.key)).toEqual(['mx', 'spf', 'dkim', 'dmarc', 'mail_from']);
    expect(records.filter((r) => r.required).map((r) => r.key)).toEqual(['mx', 'spf', 'dkim']);
  });

  it('returns green when MX, SPF, DKIM (CNAME), DMARC (quarantine), and Custom MAIL FROM all pass', async () => {
    const resolver = createMockResolver({
      mx: {
        'brand-a.com': [
          { exchange: 'route1.mx.cloudflare.net.', priority: 10 },
          { exchange: 'route2.mx.cloudflare.net', priority: 20 },
          { exchange: 'route3.mx.cloudflare.net', priority: 30 },
        ],
        'mail.brand-a.com': [
          { exchange: 'feedback-smtp.us-east-1.amazonses.com', priority: 10 },
        ],
      },
      txt: {
        'brand-a.com': [['v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all']],
        '_dmarc.brand-a.com': [['v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@brand-a.com']],
        'mail.brand-a.com': [['v=spf1 include:amazonses.com ~all']],
      },
      cname: {
        's1._domainkey.brand-a.com': ['s1.dkim.amazonses.com'],
      },
    });

    const result = await inspectDomainDns(baseSpec, resolver);
    expect(result.dnsHealth).toBe('green');
    expect(result.records.every((r) => r.status === 'pass')).toBe(true);
  });

  it('returns yellow when required MX/SPF/DKIM pass but DMARC is p=none and MAIL FROM is missing', async () => {
    const resolver = createMockResolver({
      mx: {
        'brand-a.com': [{ exchange: 'route1.mx.cloudflare.net', priority: 10 }],
      },
      txt: {
        'brand-a.com': [['v=spf1 include:amazonses.com -all']],
        's1._domainkey.brand-a.com': [['v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC']],
        '_dmarc.brand-a.com': [['v=DMARC1; p=none;']],
      },
    });

    const result = await inspectDomainDns(baseSpec, resolver);
    expect(result.dnsHealth).toBe('yellow');
    const byKey = Object.fromEntries(result.records.map((r) => [r.key, r.status]));
    expect(byKey.mx).toBe('pass');
    expect(byKey.spf).toBe('pass');
    expect(byKey.dkim).toBe('pass');
    expect(byKey.dmarc).toBe('warn');
    expect(byKey.mail_from).toBe('warn');
  });

  it('returns red when required DKIM is missing or multiple SPF records exist', async () => {
    const resolver = createMockResolver({
      mx: {
        'brand-a.com': [{ exchange: 'route1.mx.cloudflare.net', priority: 10 }],
      },
      txt: {
        'brand-a.com': [
          ['v=spf1 include:amazonses.com ~all'],
          ['v=spf1 include:_spf.google.com ~all'],
        ],
      },
    });

    const result = await inspectDomainDns(baseSpec, resolver);
    expect(result.dnsHealth).toBe('red');
    const spf = result.records.find((r) => r.key === 'spf');
    const dkim = result.records.find((r) => r.key === 'dkim');
    expect(spf?.status).toBe('fail');
    expect(spf?.hint).toContain('多条 v=spf1');
    expect(dkim?.status).toBe('fail');
  });
});
