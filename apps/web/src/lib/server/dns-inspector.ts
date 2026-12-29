import dns from 'node:dns/promises';
import type {
  DnsHealthLevel,
  DnsRecordCheck,
  DnsRecordStatus,
  OutboundChannel,
} from '@/lib/contracts';
import {
  getDefaultMailFromSubdomain,
  isValidAwsSesDkimToken,
  normalizeDkimSelectors,
} from '@/lib/domain-dkim';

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
  dkimSelector?: string;
  dkimSelectors?: string[];
  dkimPublicKey?: string;
  mailFromSubdomain?: string;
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

/**
 * Validates that a DKIM TXT record contains a non-empty base64 public key in its `p=` tag.
 * Supports both full RFC 6376 records (`v=DKIM1; k=rsa; p=...`) and AWS SES Easy DKIM
 * hosted records (`p=MIGfMA0...`, where `v=DKIM1;` is often omitted).
 */
export function hasValidDkimPublicKey(txt: string, expectedPublicKey?: string): boolean {
  const normalized = txt.trim();
  if (!normalized) return false;

  const match = /(?:^|;\s*)p=([A-Za-z0-9+/=\s]+?)(?:\s*;|$)/i.exec(normalized);
  if (!match?.[1]) return false;

  const keyMaterial = match[1].replace(/\s+/g, '');
  if (keyMaterial.length < 32) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(keyMaterial)) return false;

  if (expectedPublicKey?.trim()) {
    const expectedClean = expectedPublicKey.trim().replace(/\s+/g, '');
    return keyMaterial.includes(expectedClean);
  }
  return true;
}

function resolveEffectiveSelectors(spec: DomainDnsSpec): string[] {
  const normalized = normalizeDkimSelectors(spec.dkimSelectors, spec.dkimSelector);
  if (normalized.length > 0) return normalized;
  if (spec.outboundChannel === 'resend_mvp') {
    return ['resend'];
  }
  return [];
}

function resolveEffectiveMailFromSubdomain(spec: DomainDnsSpec): string {
  const raw = spec.mailFromSubdomain?.trim().toLowerCase();
  return raw || getDefaultMailFromSubdomain(spec.outboundChannel);
}

function buildDkimExpectation(
  spec: DomainDnsSpec,
  selectors: string[],
  sesRegion: string,
): {
  type: 'TXT' | 'CNAME';
  host: string;
  expectedValue: string;
  defaultHint: string;
} {
  const domain = normalizeHost(spec.domain);
  const publicKey = spec.dkimPublicKey?.trim();

  if (publicKey) {
    const sel = selectors[0] || (spec.outboundChannel === 'resend_mvp' ? 'resend' : 'dkim');
    return {
      type: 'TXT',
      host: `${sel}._domainkey`,
      expectedValue: `v=DKIM1; k=rsa; p=${publicKey}`,
      defaultHint: `请在 DNS 添加 ${sel}._domainkey.${domain} 的 DKIM 公钥 TXT 记录`,
    };
  }

  if (spec.outboundChannel === 'aws_ses_daily') {
    if (selectors.length === 0) {
      return {
        type: 'CNAME',
        host: '<token1..3>._domainkey',
        expectedValue: `请先在 AWS SES（${sesRegion}）创建 Domain Identity（Easy DKIM），获取 3 个 32 位 token 并配置 <token>._domainkey -> <token>.dkim.amazonses.com`,
        defaultHint: `请先在 AWS SES（${sesRegion}）控制台创建 ${domain} 的 Domain Identity（选择 Easy DKIM），复制签发的 3 个 32 位小写字母数字 token 填入配置，并在 Cloudflare 添加 3 条 CNAME（灰云 DNS Only）。`,
      };
    }

    const host =
      selectors.length === 1
        ? `${selectors[0]}._domainkey`
        : `{${selectors.join(',')}}._domainkey`;
    const expectedValue = selectors
      .map((s) => `${s}._domainkey -> ${s}.dkim.amazonses.com`)
      .join('\n');

    const defaultHint =
      selectors.length < 3
        ? `当前已填写 ${selectors.length}/3 个 AWS SES Easy DKIM token；请在 Cloudflare 添加对应 CNAME（灰云 DNS Only），并建议补全全部 3 个 token 以支持密钥自动轮换。`
        : `请在 Cloudflare 添加上述 3 条 AWS SES Easy DKIM CNAME 记录（务必关闭橙云代理，设为灰云 DNS Only）。`;

    return {
      type: 'CNAME',
      host,
      expectedValue,
      defaultHint,
    };
  }

  const resendSel = selectors[0] || 'resend';
  return {
    type: 'TXT',
    host: `${resendSel}._domainkey`,
    expectedValue: `v=DKIM1; k=rsa; p=<Resend 控制台签发公钥>`,
    defaultHint: `请在 DNS 添加 ${resendSel}._domainkey.${domain} 的 Resend DKIM 公钥 TXT 记录`,
  };
}

export function buildRecommendedDnsRecords(spec: DomainDnsSpec): DnsRecordCheck[] {
  const domain = normalizeHost(spec.domain);
  const sesRegion = (spec.sesRegion || 'us-east-1').trim().toLowerCase();
  const mxList =
    spec.expectedMxHosts.length > 0
      ? spec.expectedMxHosts.map(normalizeHost)
      : ['route1.mx.cloudflare.net', 'route2.mx.cloudflare.net', 'route3.mx.cloudflare.net'];
  const selectors = resolveEffectiveSelectors(spec);
  const mailFromSub = resolveEffectiveMailFromSubdomain(spec);
  const dkimExpectation = buildDkimExpectation(spec, selectors, sesRegion);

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
      type: dkimExpectation.type,
      host: dkimExpectation.host,
      expectedValue: dkimExpectation.expectedValue,
      observedValues: [],
      status: 'pending',
      hint: dkimExpectation.defaultHint,
    },
    {
      key: 'dmarc',
      required: false,
      type: 'TXT',
      host: '_dmarc',
      expectedValue: `v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@${domain}`,
      observedValues: [],
      status: 'pending',
      hint: '建议配置 DMARC 策略（观察期可先用 p=none，稳定后升级 p=quarantine 或 p=reject）提升外发到达率',
    },
    {
      key: 'mail_from',
      required: false,
      type: 'MX',
      host: mailFromSub,
      expectedValue: `10 ${getExpectedMailFromMx(spec.outboundChannel, sesRegion)} + TXT "v=spf1 include:amazonses.com ~all"`,
      observedValues: [],
      status: 'pending',
      hint: `推荐配置自定义 MAIL FROM 子域 ${mailFromSub}.${domain}（Region: ${sesRegion}）以消除第三方代发字样`,
    },
  ];
}

interface ResolveOutcome<T> {
  value: T;
  errorCode?: string;
}

async function safeResolveDetailed<T>(
  fn: () => Promise<T>,
  fallback: T,
): Promise<ResolveOutcome<T>> {
  try {
    return { value: await fn() };
  } catch (err) {
    let errorCode = 'ERROR';
    if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
      errorCode = (err as { code: string }).code.toUpperCase();
    } else if (err instanceof Error) {
      if (/NXDOMAIN|ENOTFOUND/i.test(err.message)) {
        errorCode = 'ENOTFOUND';
      } else if (/ENODATA|NODATA/i.test(err.message)) {
        errorCode = 'ENODATA';
      }
    }
    return { value: fallback, errorCode };
  }
}

function joinTxt(chunks: string[][]): string[] {
  return chunks.map((parts) => parts.join('').trim()).filter(Boolean);
}

async function resolveCnameTargetTxt(
  initialTarget: string,
  resolver: DnsResolver,
): Promise<{ finalTarget: string; txts: string[]; errorCode?: string }> {
  let current = normalizeHost(initialTarget);
  const visited = new Set<string>([current]);

  for (let hop = 0; hop < 3; hop += 1) {
    const txtRes = await safeResolveDetailed(() => resolver.resolveTxt(current), [] as string[][]);
    const txts = joinTxt(txtRes.value);
    if (txts.length > 0) {
      return { finalTarget: current, txts };
    }

    const cnameRes = await safeResolveDetailed(() => resolver.resolveCname(current), [] as string[]);
    const nextRaw = cnameRes.value[0];
    if (!nextRaw) {
      return { finalTarget: current, txts: [], errorCode: txtRes.errorCode };
    }

    const next = normalizeHost(nextRaw);
    if (visited.has(next)) {
      return { finalTarget: current, txts: [], errorCode: 'CNAME_LOOP' };
    }
    visited.add(next);
    current = next;
  }

  return { finalTarget: current, txts: [], errorCode: 'CNAME_DEPTH' };
}

export async function inspectDomainDns(
  spec: DomainDnsSpec,
  resolver: DnsResolver = defaultDnsResolver,
): Promise<DnsInspectionResult> {
  const domain = normalizeHost(spec.domain);
  const sesRegion = (spec.sesRegion || 'us-east-1').trim().toLowerCase();
  const expectedMx = (
    spec.expectedMxHosts.length > 0
      ? spec.expectedMxHosts
      : ['route1.mx.cloudflare.net', 'route2.mx.cloudflare.net', 'route3.mx.cloudflare.net']
  ).map(normalizeHost);

  const selectors = resolveEffectiveSelectors(spec);
  const mailFromSub = resolveEffectiveMailFromSubdomain(spec);
  const dmarcFqdn = `_dmarc.${domain}`;
  const mailFromFqdn = `${mailFromSub}.${domain}`;
  const dkimExpectation = buildDkimExpectation(spec, selectors, sesRegion);

  const [mxRes, rootTxtRes, dmarcTxtRes, mailFromMxRes, mailFromTxtRes] = await Promise.all([
    safeResolveDetailed(() => resolver.resolveMx(domain), [] as MxRecord[]),
    safeResolveDetailed(() => resolver.resolveTxt(domain), [] as string[][]),
    safeResolveDetailed(() => resolver.resolveTxt(dmarcFqdn), [] as string[][]),
    safeResolveDetailed(() => resolver.resolveMx(mailFromFqdn), [] as MxRecord[]),
    safeResolveDetailed(() => resolver.resolveTxt(mailFromFqdn), [] as string[][]),
  ]);

  const mxRecords = mxRes.value;
  const rootTxts = joinTxt(rootTxtRes.value);
  const dmarcTxts = joinTxt(dmarcTxtRes.value);
  const mailFromMx = mailFromMxRes.value;
  const mailFromTxts = joinTxt(mailFromTxtRes.value);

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

  // 3. DKIM check (required) with secondary CNAME target TXT resolution
  const observedDkim: string[] = [];
  let dkimStatus: DnsRecordStatus = 'pending';
  let dkimHint: string | undefined;

  if (selectors.length === 0) {
    dkimStatus = 'pending';
    dkimHint = `尚未填写 AWS SES Easy DKIM token：请先在 AWS SES（${sesRegion}）控制台创建 ${domain} 的 Domain Identity（Easy DKIM），复制 3 个 32 位小写字母数字 token 填入域名配置并添加对应 CNAME（灰云 DNS Only）后再复检。`;
  } else {
    const missingSelectors: string[] = [];
    const failedDetails: string[] = [];
    let validCount = 0;

    for (const sel of selectors) {
      const fqdn = `${sel}._domainkey.${domain}`;
      const [cnameRes, directTxtRes] = await Promise.all([
        safeResolveDetailed(() => resolver.resolveCname(fqdn), [] as string[]),
        safeResolveDetailed(() => resolver.resolveTxt(fqdn), [] as string[][]),
      ]);

      const cnames = cnameRes.value.map(normalizeHost).filter(Boolean);
      const directTxts = joinTxt(directTxtRes.value);

      if (cnames.length > 0) {
        const target = cnames[0]!;
        const expectedSesTarget = `${sel}.dkim.amazonses.com`;
        if (spec.outboundChannel === 'aws_ses_daily' && target !== expectedSesTarget) {
          observedDkim.push(`${sel}._domainkey CNAME ${target}（指向异常）`);
          failedDetails.push(`${sel}._domainkey 指向 ${target}（期望 ${expectedSesTarget}）`);
          continue;
        }

        const targetResolution = await resolveCnameTargetTxt(target, resolver);
        const targetValid = targetResolution.txts.some((t) =>
          hasValidDkimPublicKey(t, spec.dkimPublicKey),
        );

        if (targetValid) {
          validCount += 1;
          observedDkim.push(`${sel}._domainkey -> ${target} (DKIM 公钥有效)`);
        } else if (targetResolution.txts.length === 0) {
          const reasonTag =
            targetResolution.errorCode === 'ENOTFOUND' ||
            targetResolution.errorCode === 'NXDOMAIN'
              ? 'NXDOMAIN'
              : '目标无有效 TXT';
          observedDkim.push(`${sel}._domainkey -> ${target} (${reasonTag})`);
          failedDetails.push(
            `${sel}._domainkey -> ${target}（目标解析失败：${reasonTag}，未找到有效 DKIM 公钥）`,
          );
        } else {
          observedDkim.push(`${sel}._domainkey -> ${target} (TXT 缺少有效 p= 公钥)`);
          failedDetails.push(
            `${sel}._domainkey -> ${target}（目标 TXT 未包含有效非空 p= 公钥）`,
          );
        }
      } else if (directTxts.length > 0) {
        const directValid = directTxts.some((t) => hasValidDkimPublicKey(t, spec.dkimPublicKey));
        if (directValid) {
          validCount += 1;
          observedDkim.push(`${sel}._domainkey TXT (DKIM 公钥有效)`);
        } else {
          observedDkim.push(`${sel}._domainkey TXT (缺少有效 p= 公钥)`);
          failedDetails.push(`${sel}._domainkey 的 TXT 记录缺少有效非空 p= 公钥`);
        }
      } else {
        missingSelectors.push(`${sel}._domainkey`);
      }
    }

    if (missingSelectors.length > 0 || failedDetails.length > 0) {
      dkimStatus = 'fail';
      const parts: string[] = [];
      if (selectors.length > 1) {
        parts.push(`有效 ${validCount}/${selectors.length} 条`);
      }
      if (missingSelectors.length > 0) {
        parts.push(`缺失：${missingSelectors.join(', ')}`);
      }
      if (failedDetails.length > 0) {
        parts.push(`失效/异常：${failedDetails.join('；')}`);
      }
      const hasNonStandardSesToken =
        spec.outboundChannel === 'aws_ses_daily' &&
        !spec.dkimPublicKey?.trim() &&
        selectors.some((s) => !isValidAwsSesDkimToken(s));
      const placeholderNote = hasNonStandardSesToken
        ? ` 检测到非标准 32 位 Easy DKIM token（请勿使用 s1 等占位符），请先在 AWS SES（${sesRegion}）获取 3 个真实 32 位 token 并替换 DNS 记录。`
        : '';
      dkimHint = `DKIM 校验未通过（${parts.join('；')}）。在 Cloudflare 添加 DKIM 记录时务必关闭橙云（设为灰云 DNS Only）。${placeholderNote}`;
    } else {
      dkimStatus = 'pass';
      if (
        spec.outboundChannel === 'aws_ses_daily' &&
        !spec.dkimPublicKey?.trim() &&
        selectors.length < 3
      ) {
        dkimHint = `已验证 ${selectors.length}/3 条 Easy DKIM 记录（向下兼容）；建议补齐 AWS SES 签发的全部 3 个 token 以支持密钥自动轮换。`;
      }
    }
  }

  // 4. DMARC check (recommended)
  const dmarcRecords = dmarcTxts.filter((t) => /^v=dmarc1(\s*;|$)/i.test(t));
  let dmarcStatus: DnsRecordStatus = 'warn';
  let dmarcHint: string | undefined;

  if (dmarcRecords.length === 0) {
    dmarcStatus = 'warn';
    dmarcHint = `尚未配置 _dmarc.${domain}，建议先添加观察期记录（p=none）或 p=quarantine 提高到达率`;
  } else if (dmarcRecords.length > 1) {
    dmarcStatus = 'fail';
    dmarcHint = `检测到 ${dmarcRecords.length} 条重复的 DMARC 记录（RFC 7489 要求最多 1 条），请合并保留唯一记录`;
  } else {
    const dmarc = dmarcRecords[0]!.toLowerCase();
    const policyMatch = /\bp=(none|quarantine|reject)\b/.exec(dmarc);
    const policy = policyMatch?.[1];
    if (policy === 'quarantine' || policy === 'reject') {
      dmarcStatus = 'pass';
    } else if (policy === 'none') {
      dmarcStatus = 'warn';
      dmarcHint = 'DMARC 当前为监控模式（p=none），稳定观察 7–14 天后建议升级至 p=quarantine 或 p=reject';
    } else {
      dmarcStatus = 'warn';
      dmarcHint = 'DMARC 记录缺少有效的 p= 策略字段';
    }
  }

  // 5. Custom MAIL FROM check (recommended on AWS SES, required on Resend)
  const expectedMailFromMx = getExpectedMailFromMx(spec.outboundChannel, sesRegion);
  const observedMailFrom: string[] = [
    ...mailFromMx
      .slice()
      .sort((a, b) => a.priority - b.priority)
      .map((m) => `MX ${m.priority} ${normalizeHost(m.exchange)}`),
    ...mailFromTxts.map((t) => `TXT ${t}`),
  ];

  const exactRegionMx = mailFromMx.some((m) => normalizeHost(m.exchange) === expectedMailFromMx);
  const wrongRegionMx = mailFromMx.find((m) => {
    const ex = normalizeHost(m.exchange);
    return (
      /^feedback-smtp\.[a-z0-9-]+\.amazonses\.com$/i.test(ex) && ex !== expectedMailFromMx
    );
  });

  const mailFromSpfRecords = mailFromTxts.filter((t) => /^v=spf1(?:\s|$)/i.test(t.trim()));
  const hasMultipleMailFromSpf = mailFromSpfRecords.length > 1;
  const hasValidMailFromSpf =
    mailFromSpfRecords.length === 1 &&
    mailFromSpfRecords[0]!.toLowerCase().includes('include:amazonses.com');

  const mailFromFailStatus: DnsRecordStatus =
    spec.outboundChannel === 'resend_mvp' ? 'fail' : 'warn';
  let mailFromStatus: DnsRecordStatus = mailFromFailStatus;
  let mailFromHint: string | undefined;

  if (exactRegionMx && hasValidMailFromSpf) {
    mailFromStatus = 'pass';
  } else if (wrongRegionMx && hasValidMailFromSpf) {
    mailFromStatus = 'warn';
    mailFromHint = `检测到 ${mailFromFqdn} 的 MX 指向 ${normalizeHost(wrongRegionMx.exchange)}，与当前配置的 AWS_SES_REGION（${sesRegion}，期望 ${expectedMailFromMx}）不一致，请修正为同区域 MX 后复检`;
  } else {
    const issues: string[] = [];
    if (wrongRegionMx) {
      issues.push(
        `MX 指向 ${normalizeHost(wrongRegionMx.exchange)}，与当前 AWS_SES_REGION（${sesRegion}，期望 ${expectedMailFromMx}）不一致`,
      );
    } else if (!exactRegionMx) {
      issues.push(`缺少 MX 10 ${expectedMailFromMx}`);
    }

    if (hasMultipleMailFromSpf) {
      issues.push(`检测到 ${mailFromSpfRecords.length} 条重复的 v=spf1 TXT 记录，请合并为唯一一条`);
    } else if (!hasValidMailFromSpf) {
      issues.push('缺少配套 TXT "v=spf1 include:amazonses.com ~all"');
    }

    mailFromStatus = mailFromFailStatus;
    mailFromHint =
      spec.outboundChannel === 'resend_mvp'
        ? `Resend 依赖 ${mailFromFqdn} 完成退信与 SPF 校验：${issues.join('；')}`
        : `推荐配置 Custom MAIL FROM（${mailFromFqdn}）以消除代发字样并实现严格 SPF 对齐：${issues.join('；')}`;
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
      type: dkimExpectation.type,
      host: dkimExpectation.host,
      expectedValue: dkimExpectation.expectedValue,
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
      required: spec.outboundChannel === 'resend_mvp',
      type: 'MX',
      host: mailFromSub,
      expectedValue: `10 ${expectedMailFromMx} + TXT "v=spf1 include:amazonses.com ~all"`,
      observedValues: observedMailFrom,
      status: mailFromStatus,
      ...(mailFromHint ? { hint: mailFromHint } : {}),
    },
  ];

  // Overall red / yellow / green calculation (aligned with infra/dns computeDnsHealth)
  const requiredNotPassed = records.some(
    (r) => r.required && (r.status === 'fail' || r.status === 'pending'),
  );
  const anyFail = records.some((r) => r.status === 'fail');
  const anyWarnOrPending = records.some((r) => r.status === 'warn' || r.status === 'pending');
  const dnsHealth: DnsHealthLevel =
    requiredNotPassed || anyFail ? 'red' : anyWarnOrPending ? 'yellow' : 'green';

  return {
    dnsHealth,
    records,
    checkedAt: new Date().toISOString(),
  };
}
