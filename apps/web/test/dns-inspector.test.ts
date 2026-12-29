import { describe, expect, it } from 'vitest';
import {
  buildRecommendedDnsRecords,
  hasValidDkimPublicKey,
  inspectDomainDns,
  type DnsResolver,
} from '@/lib/server/dns-inspector';

const TOKEN_1 = '67ume4frdb4gw6k3t25vrkpnthnl3iht';
const TOKEN_2 = 'abc123def456ghi789jkl012mno345pq';
const TOKEN_3 = 'xyz987wvu654tsr321qpo098nml765kj';
const AWS_SES_DKIM_TXT =
  'p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC1234567890abcdefghijklmnopqrstuvwxyz';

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
    dkimSelectors: [TOKEN_1, TOKEN_2, TOKEN_3],
    mailFromSubdomain: 'bounce',
    sesRegion: 'us-west-1',
  };

  it('validates DKIM public keys including AWS SES format without v=DKIM1', () => {
    expect(hasValidDkimPublicKey(AWS_SES_DKIM_TXT)).toBe(true);
    expect(hasValidDkimPublicKey(`v=DKIM1; k=rsa; ${AWS_SES_DKIM_TXT}`)).toBe(true);
    expect(hasValidDkimPublicKey('v=DKIM1; p=')).toBe(false);
    expect(hasValidDkimPublicKey('v=DKIM1; k=rsa; p=too-short')).toBe(false);
    expect(hasValidDkimPublicKey('v=spf1 include:amazonses.com ~all')).toBe(false);
  });

  it('never recommends fake s1 placeholder when aws_ses_daily has no DKIM tokens and marks DKIM pending (red)', async () => {
    const emptyTokenSpec = {
      domain: 'kblhaus.com',
      outboundChannel: 'aws_ses_daily' as const,
      expectedMxHosts: baseSpec.expectedMxHosts,
      dkimSelectors: [],
      sesRegion: 'us-west-1',
    };

    const recommended = buildRecommendedDnsRecords(emptyTokenSpec);
    expect(recommended.map((r) => r.key)).toEqual(['mx', 'spf', 'dkim', 'dmarc', 'mail_from']);
    const dkimRec = recommended.find((r) => r.key === 'dkim')!;
    expect(dkimRec.host).toBe('<token1..3>._domainkey');
    expect(dkimRec.expectedValue).not.toContain('s1.dkim.amazonses.com');
    expect(dkimRec.expectedValue).toContain('AWS SES（us-west-1）');

    const mailFromRec = recommended.find((r) => r.key === 'mail_from')!;
    expect(mailFromRec.host).toBe('bounce');
    expect(mailFromRec.expectedValue).toContain('feedback-smtp.us-west-1.amazonses.com');

    const inspected = await inspectDomainDns(
      emptyTokenSpec,
      createMockResolver({
        mx: {
          'kblhaus.com': [{ exchange: 'route1.mx.cloudflare.net', priority: 10 }],
        },
        txt: {
          'kblhaus.com': [['v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all']],
        },
      }),
    );
    expect(inspected.dnsHealth).toBe('red');
    expect(inspected.records.find((r) => r.key === 'dkim')?.status).toBe('pending');
  });

  it('fails placeholder s1._domainkey -> s1.dkim.amazonses.com when CNAME target is NXDOMAIN', async () => {
    const resolver = createMockResolver({
      mx: {
        'kblhaus.com': [
          { exchange: 'route1.mx.cloudflare.net', priority: 10 },
          { exchange: 'route2.mx.cloudflare.net', priority: 20 },
          { exchange: 'route3.mx.cloudflare.net', priority: 30 },
        ],
        'mail.kblhaus.com': [
          { exchange: 'feedback-smtp.us-west-1.amazonses.com', priority: 10 },
        ],
      },
      txt: {
        'kblhaus.com': [['v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all']],
        '_dmarc.kblhaus.com': [['v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@kblhaus.com']],
        'mail.kblhaus.com': [['v=spf1 include:amazonses.com ~all']],
        // s1.dkim.amazonses.com intentionally absent -> throws ENOTFOUND (NXDOMAIN)
      },
      cname: {
        's1._domainkey.kblhaus.com': ['s1.dkim.amazonses.com'],
      },
    });

    const result = await inspectDomainDns(
      {
        ...baseSpec,
        domain: 'kblhaus.com',
        dkimSelectors: undefined,
        dkimSelector: 's1',
        mailFromSubdomain: 'mail',
      },
      resolver,
    );

    expect(result.dnsHealth).toBe('red');
    const dkim = result.records.find((r) => r.key === 'dkim');
    expect(dkim?.status).toBe('fail');
    expect(dkim?.hint).toContain('NXDOMAIN');
    expect(dkim?.hint).toContain('32 位');
  });

  it('returns green when MX, SPF, 3 Easy DKIM CNAME targets with valid p=, DMARC, and region-matched MAIL FROM all pass', async () => {
    const resolver = createMockResolver({
      mx: {
        'brand-a.com': [
          { exchange: 'route1.mx.cloudflare.net.', priority: 10 },
          { exchange: 'route2.mx.cloudflare.net', priority: 20 },
          { exchange: 'route3.mx.cloudflare.net', priority: 30 },
        ],
        'bounce.brand-a.com': [
          { exchange: 'feedback-smtp.us-west-1.amazonses.com', priority: 10 },
        ],
      },
      txt: {
        'brand-a.com': [['v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all']],
        '_dmarc.brand-a.com': [['v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@brand-a.com']],
        'bounce.brand-a.com': [['v=spf1 include:amazonses.com ~all']],
        [`${TOKEN_1}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
        [`${TOKEN_2}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
        [`${TOKEN_3}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
      },
      cname: {
        [`${TOKEN_1}._domainkey.brand-a.com`]: [`${TOKEN_1}.dkim.amazonses.com`],
        [`${TOKEN_2}._domainkey.brand-a.com`]: [`${TOKEN_2}.dkim.amazonses.com`],
        [`${TOKEN_3}._domainkey.brand-a.com`]: [`${TOKEN_3}.dkim.amazonses.com`],
      },
    });

    const result = await inspectDomainDns(baseSpec, resolver);
    expect(result.dnsHealth).toBe('green');
    expect(result.records.every((r) => r.status === 'pass')).toBe(true);
  });

  it('supports legacy single real Easy DKIM selector (pass) and fails when 1 of 3 selectors is missing or invalid', async () => {
    const singleResult = await inspectDomainDns(
      {
        ...baseSpec,
        dkimSelectors: [TOKEN_1],
      },
      createMockResolver({
        mx: { 'brand-a.com': [{ exchange: 'route1.mx.cloudflare.net', priority: 10 }] },
        txt: {
          'brand-a.com': [['v=spf1 include:amazonses.com -all']],
          [`${TOKEN_1}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
          '_dmarc.brand-a.com': [['v=DMARC1; p=none;']],
        },
        cname: {
          [`${TOKEN_1}._domainkey.brand-a.com`]: [`${TOKEN_1}.dkim.amazonses.com`],
        },
      }),
    );
    expect(singleResult.records.find((r) => r.key === 'dkim')?.status).toBe('pass');
    expect(singleResult.dnsHealth).toBe('yellow');

    // Partial failure among 3 selectors: TOKEN_1 valid, TOKEN_2 target TXT empty p=, TOKEN_3 missing
    const partialResult = await inspectDomainDns(
      baseSpec,
      createMockResolver({
        mx: { 'brand-a.com': [{ exchange: 'route1.mx.cloudflare.net', priority: 10 }] },
        txt: {
          'brand-a.com': [['v=spf1 include:amazonses.com -all']],
          [`${TOKEN_1}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
          [`${TOKEN_2}.dkim.amazonses.com`]: [['v=DKIM1; p=']],
        },
        cname: {
          [`${TOKEN_1}._domainkey.brand-a.com`]: [`${TOKEN_1}.dkim.amazonses.com`],
          [`${TOKEN_2}._domainkey.brand-a.com`]: [`${TOKEN_2}.dkim.amazonses.com`],
        },
      }),
    );
    const dkim = partialResult.records.find((r) => r.key === 'dkim');
    expect(dkim?.status).toBe('fail');
    expect(dkim?.hint).toContain('有效 1/3 条');
    expect(dkim?.hint).toContain(TOKEN_2);
    expect(dkim?.hint).toContain(TOKEN_3);
    expect(partialResult.dnsHealth).toBe('red');
  });

  it('warns on Custom MAIL FROM when SPF TXT is missing or AWS SES Region mismatches', async () => {
    const commonTxt = {
      'brand-a.com': [['v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all']],
      '_dmarc.brand-a.com': [['v=DMARC1; p=reject; rua=mailto:dmarc@brand-a.com']],
      [`${TOKEN_1}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
      [`${TOKEN_2}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
      [`${TOKEN_3}.dkim.amazonses.com`]: [[AWS_SES_DKIM_TXT]],
    };
    const commonCname = {
      [`${TOKEN_1}._domainkey.brand-a.com`]: [`${TOKEN_1}.dkim.amazonses.com`],
      [`${TOKEN_2}._domainkey.brand-a.com`]: [`${TOKEN_2}.dkim.amazonses.com`],
      [`${TOKEN_3}._domainkey.brand-a.com`]: [`${TOKEN_3}.dkim.amazonses.com`],
    };

    // Case 1: MX points to us-east-1 instead of configured us-west-1
    const regionMismatch = await inspectDomainDns(
      baseSpec,
      createMockResolver({
        mx: {
          'brand-a.com': [{ exchange: 'route1.mx.cloudflare.net', priority: 10 }],
          'bounce.brand-a.com': [
            { exchange: 'feedback-smtp.us-east-1.amazonses.com', priority: 10 },
          ],
        },
        txt: {
          ...commonTxt,
          'bounce.brand-a.com': [['v=spf1 include:amazonses.com ~all']],
        },
        cname: commonCname,
      }),
    );
    const mfMismatch = regionMismatch.records.find((r) => r.key === 'mail_from');
    expect(mfMismatch?.status).toBe('warn');
    expect(mfMismatch?.hint).toContain('us-west-1');
    expect(regionMismatch.dnsHealth).toBe('yellow');

    // Case 2: MX region matches, but SPF TXT on MAIL FROM subdomain is missing
    const missingTxt = await inspectDomainDns(
      baseSpec,
      createMockResolver({
        mx: {
          'brand-a.com': [{ exchange: 'route1.mx.cloudflare.net', priority: 10 }],
          'bounce.brand-a.com': [
            { exchange: 'feedback-smtp.us-west-1.amazonses.com', priority: 10 },
          ],
        },
        txt: commonTxt,
        cname: commonCname,
      }),
    );
    const mfMissingTxt = missingTxt.records.find((r) => r.key === 'mail_from');
    expect(mfMissingTxt?.status).toBe('warn');
    expect(mfMissingTxt?.hint).toContain('TXT');
    expect(missingTxt.dnsHealth).toBe('yellow');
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
