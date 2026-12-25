import dns from 'node:dns/promises';
import type {
  DnsHealthLevel,
  DnsRecordCheck,
  DnsRecordStatus,
  OutboundChannel,
} from '@/lib/contracts';

export interface MxRecord {
  exchange: string;
  priority: number;
}

export interface DnsResolver {
  resolveMx(hostname: string): Promise<MxRecord[]>;
  resolveTxt(hostname: string): Promise<string[][]>;
  resolveCname(hostname: string): Promise<string[]>;
}

export const defaultDnsResolver: DnsResolver = {
  resolveMx: (hostname) => dns.resolveMx(hostname),
  resolveTxt: (hostname) => dns.resolveTxt(hostname),
  resolveCname: (hostname) => dns.resolveCname(hostname),
};

export interface DomainDnsSpec {
  domain: string;
  outboundChannel: OutboundChannel;
  expectedMxHosts: string[];
  dkimSelector: string;
  dkimPublicKey?: string;
  mailFromSubdomain: string;
  sesRegion?: string;
}

export interface DnsInspectionResult {
  dnsHealth: DnsHealthLevel;
  records: DnsRecordCheck[];
  checkedAt: string;
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.+$/, '');
}

function getExpectedSpfInclude(channel: OutboundChannel): string {
  return channel === 'resend_mvp' ? 'include:amazonses.com' : 'include:amazonses.com';
}

function getExpectedSpfValue(channel: OutboundChannel): string {
  if (channel === 'resend_mvp') {
    return 'v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all';
  }
  return 'v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all';
}

function getExpectedMailFromMx(channel: OutboundChannel, sesRegion: string): string {
  if (channel === 'resend_mvp') {
    return `feedback-smtp.${sesRegion}.amazonses.com`;
  }
  return `feedback-smtp.${sesRegion}.amazonses.com`;
}

export function buildRecommendedDnsRecords(spec: DomainDnsSpec): DnsRecordCheck[] {
  const domain = normalizeHost(spec.domain);
  const sesRegion = spec.sesRegion || 'us-east-1';
  const mxList =
    spec.expectedMxHosts.length > 0
      ? spec.expectedMxHosts.map(normalizeHost)
      : ['route1.mx.cloudflare.net', 'route2.mx.cloudflare.net', 'route3.mx.cloudflare.net'];
  const selector = (spec.dkimSelector || 's1').trim().toLowerCase();
  const mailFromSub = (spec.mailFromSubdomain || 'mail').trim().toLowerCase();

  const dkimExpected = spec.dkimPublicKey?.trim()
    ? `v=DKIM1; k=rsa; p=${spec.dkimPublicKey.trim()}`
    : `${selector}.dkim.amazonses.com（或填写发信平台签发的 v=DKIM1; p=... TXT 记录）`;

  return [
    {
      key: 'mx',
      required: true,
      type: 'MX',
      host: '@',
      expectedValue: mxList.map((h, i) => `${(i + 1) * 10} ${h}`).join(' / '),
      observedValues: [],
      status: 'pending',
      hint: '请在 Cloudflare DNS 中开启 Email Routing 并保留上述 MX 指向（无需暴露 25 端口）',
    },
    {
      key: 'spf',
      required: true,
      type: 'TXT',
      host: '@',
      expectedValue: getExpectedSpfValue(spec.outboundChannel),
      observedValues: [],
      status: 'pending',
      hint: '请添加唯一一条 v=spf1 TXT 记录，包含入站转发与出站中继（AWS SES / Resend）授权',
    },
    {
      key: 'dkim',
      required: true,
      type: spec.dkimPublicKey?.trim() ? 'TXT' : 'CNAME',
      host: `${selector}._domainkey`,
      expectedValue: dkimExpected,
      observedValues: [],
      status: 'pending',
      hint: `请在 DNS 添加 ${selector}._domainkey.${domain} 的 DKIM 公钥 TXT 或发信商 CNAME 记录`,
    },
    {
      key: 'dmarc',
      required: false,
      type: 'TXT',
      host: '_dmarc',
      expectedValue: `v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@${domain}`,
      observedValues: [],
      status: 'pending',
      hint: '建议配置 DMARC 策略（p=quarantine 或 p=reject）提升外发到达率并防止域名仿冒',
    },
    {
      key: 'mail_from',
      required: false,
      type: 'MX',
      host: mailFromSub,
      expectedValue: `10 ${getExpectedMailFromMx(spec.outboundChannel, sesRegion)} + TXT "v=spf1 include:amazonses.com ~all"`,
      observedValues: [],
      status: 'pending',
      hint: `推荐配置自定义 MAIL FROM 子域 ${mailFromSub}.${domain} 以消除第三方代发字样`,
    },
  ];
}

async function safeResolve<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

export async function inspectDomainDns(
  spec: DomainDnsSpec,
  resolver: DnsResolver = defaultDnsResolver,
): Promise<DnsInspectionResult> {
  const domain = normalizeHost(spec.domain);
  const sesRegion = spec.sesRegion || 'us-east-1';
  const expectedMx = (
    spec.expectedMxHosts.length > 0
      ? spec.expectedMxHosts
      : ['route1.mx.cloudflare.net', 'route2.mx.cloudflare.net', 'route3.mx.cloudflare.net']
  ).map(normalizeHost);

  const selector = (spec.dkimSelector || 's1').trim().toLowerCase();
  const mailFromSub = (spec.mailFromSubdomain || 'mail').trim().toLowerCase();
  const dkimFqdn = `${selector}._domainkey.${domain}`;
  const dmarcFqdn = `_dmarc.${domain}`;
  const mailFromFqdn = `${mailFromSub}.${domain}`;

  const [mxRecords, rootTxtRaw, dkimTxtRaw, dkimCnames, dmarcTxtRaw, mailFromMx, mailFromTxtRaw] =
    await Promise.all([
      safeResolve(() => resolver.resolveMx(domain), []),
      safeResolve(() => resolver.resolveTxt(domain), []),
      safeResolve(() => resolver.resolveTxt(dkimFqdn), []),
      safeResolve(() => resolver.resolveCname(dkimFqdn), []),
      safeResolve(() => resolver.resolveTxt(dmarcFqdn), []),
      safeResolve(() => resolver.resolveMx(mailFromFqdn), []),
      safeResolve(() => resolver.resolveTxt(mailFromFqdn), []),
    ]);

  const joinTxt = (chunks: string[][]): string[] => chunks.map((parts) => parts.join('').trim());
  const rootTxts = joinTxt(rootTxtRaw);
  const dkimTxts = joinTxt(dkimTxtRaw);
  const dmarcTxts = joinTxt(dmarcTxtRaw);
  const mailFromTxts = joinTxt(mailFromTxtRaw);

  // 1. MX check (required)
  const observedMx = mxRecords
    .slice()
    .sort((a, b) => a.priority - b.priority)
    .map((m) => `${m.priority} ${normalizeHost(m.exchange)}`);
  const observedMxHosts = new Set(mxRecords.map((m) => normalizeHost(m.exchange)));
  const matchedMxCount = expectedMx.filter((host) => observedMxHosts.has(host)).length;

  let mxStatus: DnsRecordStatus = 'fail';
  let mxHint: string | undefined;
  if (matchedMxCount > 0 && matchedMxCount === expectedMx.length) {
    mxStatus = 'pass';
  } else if (matchedMxCount > 0) {
    // At least one expected MX present (e.g. partial Cloudflare MX set)
    mxStatus = 'pass';
    mxHint = `已检测到 ${matchedMxCount}/${expectedMx.length} 条推荐 MX 记录，建议补全全部备份 MX 以增强冗余`;
  } else if (observedMx.length > 0) {
    mxStatus = 'fail';
    mxHint = `当前 MX 指向 ${observedMx.join(', ')}，未匹配预期的入站边缘路由（${expectedMx[0]}）`;
  } else {
    mxStatus = 'fail';
    mxHint = '未查询到 MX 记录，请先在 DNS 服务商处配置入站 MX 指向';
  }

  // 2. SPF check (required)
  const spfRecords = rootTxts.filter((t) => /^v=spf1(\s|$)/i.test(t));
  const spfInclude = getExpectedSpfInclude(spec.outboundChannel);
  let spfStatus: DnsRecordStatus = 'fail';
  let spfHint: string | undefined;

  if (spfRecords.length === 0) {
    spfStatus = 'fail';
    spfHint = `未检测到 v=spf1 记录，请添加：${getExpectedSpfValue(spec.outboundChannel)}`;
  } else if (spfRecords.length > 1) {
    spfStatus = 'fail';
    spfHint = '检测到多条 v=spf1 记录（违反 RFC 7208），请合并为单条 TXT 记录';
  } else {
    const spf = spfRecords[0]!.toLowerCase();
    const hasRelay =
      spf.includes(spfInclude) ||
      spf.includes('include:_spf.resend.com') ||
      spf.includes('include:amazonses.com');
    const hasQualifier = spf.includes('~all') || spf.includes('-all');

    if (hasRelay && hasQualifier) {
      spfStatus = 'pass';
    } else if (hasRelay && !hasQualifier) {
      spfStatus = 'warn';
      spfHint = 'SPF 已包含发信通道，但建议在末尾添加 ~all 或 -all 防止伪造发信';
    } else {
      spfStatus = 'fail';
      spfHint = `当前 SPF 未授权出站中继（缺少 ${spfInclude}），外发邮件可能被拒收`;
    }
  }

  // 3. DKIM check (required)
  const observedDkim: string[] = [
    ...dkimCnames.map((c) => `CNAME ${normalizeHost(c)}`),
    ...dkimTxts,
  ];
  const validDkimTxt = dkimTxts.some((t) => {
    const lower = t.toLowerCase();
    const hasKey = lower.includes('p=') && !/p=\s*(;|$)/.test(lower);
    if (!hasKey) return false;
    if (spec.dkimPublicKey?.trim()) {
      return t.includes(spec.dkimPublicKey.trim());
    }
    return lower.includes('v=dkim1') || lower.includes('k=rsa') || lower.includes('k=ed25519');
  });
  const validDkimCname = dkimCnames.some((c) => {
    const h = normalizeHost(c);
    return h.includes('dkim') || h.includes('amazonses.com') || h.includes('resend');
  });

  let dkimStatus: DnsRecordStatus = 'fail';
  let dkimHint: string | undefined;
  if (validDkimTxt || validDkimCname) {
    dkimStatus = 'pass';
  } else if (observedDkim.length > 0) {
    dkimStatus = 'fail';
    dkimHint = `已查询到 ${dkimFqdn} 记录，但未包含有效 DKIM 公钥或发信商 CNAME 指向`;
  } else {
    dkimStatus = 'fail';
    dkimHint = `未查询到 ${dkimFqdn} 记录，请在 DNS 中添加 DKIM TXT 或 CNAME 记录`;
  }

  // 4. DMARC check (recommended)
  const dmarcRecords = dmarcTxts.filter((t) => /^v=dmarc1/i.test(t));
  let dmarcStatus: DnsRecordStatus = 'warn';
  let dmarcHint: string | undefined;

  if (dmarcRecords.length === 0) {
    dmarcStatus = 'warn';
    dmarcHint = `尚未配置 _dmarc.${domain}，建议添加 v=DMARC1; p=quarantine 提高到达率`;
  } else {
    const dmarc = dmarcRecords[0]!.toLowerCase();
    const policyMatch = /\bp=(none|quarantine|reject)\b/.exec(dmarc);
    const policy = policyMatch?.[1];
    if (policy === 'quarantine' || policy === 'reject') {
      dmarcStatus = 'pass';
    } else if (policy === 'none') {
      dmarcStatus = 'warn';
      dmarcHint = 'DMARC 当前为监控模式（p=none），稳定后建议升级至 p=quarantine 或 p=reject';
    } else {
      dmarcStatus = 'warn';
      dmarcHint = 'DMARC 记录缺少有效的 p= 策略字段';
    }
  }

  // 5. Custom MAIL FROM check (recommended)
  const observedMailFrom: string[] = [
    ...mailFromMx.map((m) => `MX ${m.priority} ${normalizeHost(m.exchange)}`),
    ...mailFromTxts.map((t) => `TXT ${t}`),
  ];
  const hasMailFromMx = mailFromMx.some((m) => {
    const ex = normalizeHost(m.exchange);
    return ex.includes('amazonses.com') || ex.includes('resend');
  });
  const hasMailFromSpf = mailFromTxts.some(
    (t) =>
      /^v=spf1\b/i.test(t) &&
      (t.toLowerCase().includes('amazonses.com') || t.toLowerCase().includes('resend')),
  );

  let mailFromStatus: DnsRecordStatus = 'warn';
  let mailFromHint: string | undefined;
  if (hasMailFromMx && hasMailFromSpf) {
    mailFromStatus = 'pass';
  } else if (hasMailFromMx || hasMailFromSpf) {
    mailFromStatus = 'warn';
    mailFromHint = `${mailFromFqdn} 仅部分配置完成，请同时补全 MX（feedback-smtp）与 SPF TXT 记录`;
  } else {
    mailFromStatus = 'warn';
    mailFromHint = `可选推荐项：配置 ${mailFromFqdn} 为 Custom MAIL FROM 可消除收件方显示的「代发」字样`;
  }

  const records: DnsRecordCheck[] = [
    {
      key: 'mx',
      required: true,
      type: 'MX',
      host: '@',
      expectedValue: expectedMx.map((h, i) => `${(i + 1) * 10} ${h}`).join(' / '),
      observedValues: observedMx,
      status: mxStatus,
      ...(mxHint ? { hint: mxHint } : {}),
    },
    {
      key: 'spf',
      required: true,
      type: 'TXT',
      host: '@',
      expectedValue: getExpectedSpfValue(spec.outboundChannel),
      observedValues: spfRecords,
      status: spfStatus,
      ...(spfHint ? { hint: spfHint } : {}),
    },
    {
      key: 'dkim',
      required: true,
      type: spec.dkimPublicKey?.trim() ? 'TXT' : 'CNAME',
      host: `${selector}._domainkey`,
      expectedValue: spec.dkimPublicKey?.trim()
        ? `v=DKIM1; k=rsa; p=${spec.dkimPublicKey.trim()}`
        : `${selector}.dkim.amazonses.com`,
      observedValues: observedDkim,
      status: dkimStatus,
      ...(dkimHint ? { hint: dkimHint } : {}),
    },
    {
      key: 'dmarc',
      required: false,
      type: 'TXT',
      host: '_dmarc',
      expectedValue: `v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@${domain}`,
      observedValues: dmarcRecords,
      status: dmarcStatus,
      ...(dmarcHint ? { hint: dmarcHint } : {}),
    },
    {
      key: 'mail_from',
      required: false,
      type: 'MX',
      host: mailFromSub,
      expectedValue: `10 ${getExpectedMailFromMx(spec.outboundChannel, sesRegion)} + TXT "v=spf1 include:amazonses.com ~all"`,
      observedValues: observedMailFrom,
      status: mailFromStatus,
      ...(mailFromHint ? { hint: mailFromHint } : {}),
    },
  ];

  // Overall red / yellow / green calculation (aligned with ui-ux-spec.md 4.3)
  const requiredFailed = records.some((r) => r.required && r.status === 'fail');
  const anyWarnOrFail = records.some((r) => r.status === 'warn' || r.status === 'fail');
  const dnsHealth: DnsHealthLevel = requiredFailed ? 'red' : anyWarnOrFail ? 'yellow' : 'green';

  return {
    dnsHealth,
    records,
    checkedAt: new Date().toISOString(),
  };
}
