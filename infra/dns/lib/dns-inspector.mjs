/**
 * SpaceY-OS 多域名邮箱 DNS 巡检核心库（零外部依赖，兼容 Node 18+ / ARM64 / Next.js BFF 直接复用）
 *
 * 输出数据结构严格对齐 docs/design/bff-api-contracts.md 第 2.2 节（DomainItem / DnsRecordCheck）：
 * - DnsHealthLevel: 'red' | 'yellow' | 'green'
 * - DnsRecordStatus: 'pass' | 'warn' | 'fail' | 'pending'
 * - DnsRecordCheck.key: 'mx' | 'spf' | 'dkim' | 'dmarc' | 'mail_from'
 */

import { Resolver } from 'node:dns/promises';

export const SUPPORTED_CHANNELS = ['aws_ses_daily', 'resend_mvp', 'hostinger_transition'];

const CLOUDFLARE_MX_REGEX = /^route[1-9]\.mx\.cloudflare\.net$/i;
const HOSTINGER_MX_REGEX = /^mx[12]\.hostinger\.com$/i;
const AWS_SES_EASY_DKIM_TOKEN_REGEX = /^[a-z0-9]{32}$/;
const DEFAULT_RESOLVERS = ['1.1.1.1', '8.8.8.8'];

/**
 * 归一化域名：转小写、去除首尾空白及末尾根点
 */
export function normalizeDomain(raw) {
  if (typeof raw !== 'string') {
    throw new Error('域名必须为字符串');
  }
  const cleaned = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (!cleaned || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(cleaned)) {
    throw new Error(`无效域名格式：${raw}`);
  }
  return cleaned;
}

/**
 * 归一化主机名（去除末尾点、转小写）
 */
function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.+$/, '');
}

/**
 * 校验 DKIM TXT 记录是否包含有效非空 Base64 公钥字段 `p=`
 * 兼容标准 `v=DKIM1; k=rsa; p=...` 及 AWS SES Easy DKIM 托管记录 `p=MIGfMA0...`
 */
export function hasValidDkimPublicKey(txt) {
  const normalized = String(txt || '').trim();
  if (!normalized) return false;
  const match = /(?:^|;\s*)p=([A-Za-z0-9+/=\s]+?)(?:\s*;|$)/i.exec(normalized);
  if (!match || !match[1]) return false;
  const keyMaterial = match[1].replace(/\s+/g, '');
  if (keyMaterial.length < 32) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(keyMaterial);
}

/**
 * 创建基于 Node 原生 dns/promises 的只读解析适配器
 */
export function createNodeDnsAdapter(servers = DEFAULT_RESOLVERS) {
  const resolver = new Resolver();
  if (Array.isArray(servers) && servers.length > 0) {
    resolver.setServers(servers);
  }

  async function safeCall(fn) {
    try {
      return await fn();
    } catch (err) {
      if (
        err &&
        (err.code === 'ENODATA' ||
          err.code === 'ENOTFOUND' ||
          err.code === 'NODATA' ||
          err.code === 'NXDOMAIN')
      ) {
        return [];
      }
      throw err;
    }
  }

  return {
    async resolveMx(hostname) {
      const records = await safeCall(() => resolver.resolveMx(hostname));
      return records
        .map((r) => ({ priority: r.priority, exchange: normalizeHost(r.exchange) }))
        .sort((a, b) => a.priority - b.priority || a.exchange.localeCompare(b.exchange));
    },
    async resolveTxt(hostname) {
      const chunksList = await safeCall(() => resolver.resolveTxt(hostname));
      return chunksList.map((chunks) => (Array.isArray(chunks) ? chunks.join('') : String(chunks)));
    },
    async resolveCname(hostname) {
      const records = await safeCall(() => resolver.resolveCname(hostname));
      return records.map(normalizeHost);
    },
  };
}

async function safeLookup(fn, fallback) {
  try {
    return { value: await fn() };
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code.toUpperCase()
        : err instanceof Error && /NXDOMAIN|ENOTFOUND/i.test(err.message)
          ? 'ENOTFOUND'
          : 'ERROR';
    if (
      code === 'ENODATA' ||
      code === 'ENOTFOUND' ||
      code === 'NODATA' ||
      code === 'NXDOMAIN'
    ) {
      return { value: fallback, errorCode: code };
    }
    throw err;
  }
}

/**
 * 对 CNAME 目标执行二次 DNS 解析（支持最多 3 跳 CNAME 链），校验目标是否存在有效 TXT 记录
 */
async function resolveCnameTargetTxt(initialTarget, dns) {
  let current = normalizeHost(initialTarget);
  const visited = new Set([current]);

  for (let hop = 0; hop < 3; hop += 1) {
    const txtRes = await safeLookup(() => dns.resolveTxt(current), []);
    const txts = (txtRes.value || []).map((t) => String(t).trim()).filter(Boolean);
    if (txts.length > 0) {
      return { finalTarget: current, txts };
    }

    const cnameRes = await safeLookup(() => dns.resolveCname(current), []);
    const nextRaw = (cnameRes.value || [])[0];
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

/**
 * 估算 SPF 记录的 DNS 查询次数（RFC 7208 硬上限 10 次）
 */
export function estimateSpfLookups(spfRecord) {
  const tokens = spfRecord.trim().split(/\s+/);
  let lookups = 0;
  for (const rawToken of tokens) {
    const token = rawToken.replace(/^[+\-~?]/, '').toLowerCase();
    if (
      token.startsWith('include:') ||
      token === 'a' ||
      token.startsWith('a:') ||
      token.startsWith('a/') ||
      token === 'mx' ||
      token.startsWith('mx:') ||
      token.startsWith('mx/') ||
      token === 'ptr' ||
      token.startsWith('ptr:') ||
      token.startsWith('exists:') ||
      token.startsWith('redirect=')
    ) {
      lookups += 1;
    }
  }
  return lookups;
}

/**
 * 解析 DMARC 标签键值对
 */
export function parseDmarcRecord(txt) {
  const tags = {};
  const parts = txt.split(';').map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim().toLowerCase();
    const v = part.slice(eqIdx + 1).trim();
    tags[k] = v;
  }
  return tags;
}

/**
 * 1. 检查入站 MX（Cloudflare Email Routing）
 */
async function checkMx(domain, dns) {
  const mxList = await dns.resolveMx(domain);
  const observedValues = mxList.map((m) => `${m.priority} ${m.exchange}`);
  const cfMatches = mxList.filter((m) => CLOUDFLARE_MX_REGEX.test(m.exchange));
  const hostingerMatches = mxList.filter((m) => HOSTINGER_MX_REGEX.test(m.exchange));

  const base = {
    key: 'mx',
    required: true,
    type: 'MX',
    host: '@',
    expectedValue: 'route1.mx.cloudflare.net / route2.mx.cloudflare.net / route3.mx.cloudflare.net',
    observedValues,
  };

  if (mxList.length === 0) {
    return {
      ...base,
      status: 'fail',
      hint: `未检测到 ${domain} 的 MX 记录。请在 Cloudflare Email Routing 中启用收信路由并添加 Cloudflare MX 记录（灰云 DNS Only）。`,
    };
  }

  if (cfMatches.length >= 2 && cfMatches.length === mxList.length) {
    return { ...base, status: 'pass' };
  }

  if (cfMatches.length > 0 && cfMatches.length < mxList.length) {
    return {
      ...base,
      status: 'warn',
      hint: '检测到 Cloudflare MX 与其他服务商 MX 混用，可能导致部分入站邮件投递到旧邮箱。请仅保留 Cloudflare Email Routing MX。',
    };
  }

  if (hostingerMatches.length > 0) {
    return {
      ...base,
      status: 'fail',
      hint: '当前 MX 仍指向 Hostinger，尚未切入 Cloudflare Email Routing。如需由 SpaceY-OS 接收入站邮件，请启用 Cloudflare Email Routing 并替换 MX。',
    };
  }

  return {
    ...base,
    status: 'fail',
    hint: `当前 MX（${observedValues.join(', ')}）未指向 Cloudflare Email Routing（route*.mx.cloudflare.net）。`,
  };
}

/**
 * 2. 检查根域名 SPF
 */
async function checkSpf(domain, channel, dns) {
  const txtRecords = await dns.resolveTxt(domain);
  const spfRecords = txtRecords.filter((t) => /^v=spf1(?:\s|$)/i.test(t.trim()));

  let expectedInclude = 'include:amazonses.com';
  let expectedValue = 'v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all';
  if (channel === 'resend_mvp') {
    expectedInclude = 'include:amazonses.com';
    expectedValue = 'v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all（注：Resend 发信主要由 send.<domain> 承载 SPF）';
  } else if (channel === 'hostinger_transition') {
    expectedInclude = 'include:_spf.mail.hostinger.com';
    expectedValue = 'v=spf1 include:_spf.mx.cloudflare.net include:_spf.mail.hostinger.com ~all';
  }

  const base = {
    key: 'spf',
    required: true,
    type: 'TXT',
    host: '@',
    expectedValue,
    observedValues: spfRecords,
  };

  if (spfRecords.length === 0) {
    return {
      ...base,
      status: 'fail',
      hint: `未检测到 ${domain} 的 SPF TXT 记录。请添加：v=spf1 include:_spf.mx.cloudflare.net ${expectedInclude} ~all`,
    };
  }

  if (spfRecords.length > 1) {
    return {
      ...base,
      status: 'fail',
      hint: `检测到 ${spfRecords.length} 条重复的 v=spf1 记录（违反 RFC 7208，会触发 SPF PermError）。请合并为唯一一条 SPF 记录。`,
    };
  }

  const spf = spfRecords[0].trim();
  const spfLower = spf.toLowerCase();
  const lookups = estimateSpfLookups(spf);
  const hasAll = /\s[+\-~?]all(?:\s|$)/i.test(spf);
  const hasPlusAll = /\s\+all(?:\s|$)/i.test(spf);

  if (hasPlusAll) {
    return {
      ...base,
      status: 'fail',
      hint: 'SPF 使用了极其危险的 "+all"（允许任意 IP 冒用发信）。请立即改为 "~all" 或 "-all"。',
    };
  }

  if (lookups > 10) {
    return {
      ...base,
      status: 'fail',
      hint: `SPF 顶层 DNS 查询数已达 ${lookups}（超过 RFC 7208 上限 10），请精简无用的 include 项。`,
    };
  }

  if (!spfLower.includes(expectedInclude)) {
    if (channel === 'resend_mvp') {
      return {
        ...base,
        status: 'warn',
        hint: `根域名 SPF 尚未包含 ${expectedInclude}（Resend 默认通过 send.${domain} 校验 SPF；建议同时在根域保留 ${expectedInclude} 以增强兼容并方便后续切 AWS SES）。`,
      };
    }
    return {
      ...base,
      status: 'fail',
      hint: `当前 SPF 缺少 ${expectedInclude}。请将现有 SPF 合并更新，确保仅存在 1 条 v=spf1 记录。`,
    };
  }

  if (!hasAll) {
    return {
      ...base,
      status: 'warn',
      hint: 'SPF 缺少结尾策略（建议添加 "~all" 软拒绝未授权发件服务器）。',
    };
  }

  if (lookups >= 8) {
    return {
      ...base,
      status: 'warn',
      hint: `SPF 有效，但顶层机制查询数已达 ${lookups}/10，后续移除旧服务商（如 Hostinger）后请顺手清理冗余 include。`,
    };
  }

  return { ...base, status: 'pass' };
}

/**
 * 3. 检查 DKIM（AWS SES Easy DKIM CNAME / Resend TXT / Hostinger CNAME）
 * 强制对 CNAME 目标执行二次 TXT 解析，校验目标非 NXDOMAIN 且包含有效非空 p= 公钥。
 */
async function checkDkim(domain, channel, dkimSelectors, dns) {
  let selectors = Array.isArray(dkimSelectors)
    ? Array.from(new Set(dkimSelectors.map((s) => s.trim().toLowerCase()).filter(Boolean)))
    : [];

  if (selectors.length === 0) {
    if (channel === 'resend_mvp') {
      selectors = ['resend'];
    } else if (channel === 'hostinger_transition') {
      selectors = ['hostingermail-a', 'hostingermail-b', 'hostingermail-c'];
    }
  }

  if (selectors.length === 0) {
    return {
      key: 'dkim',
      required: true,
      type: 'CNAME',
      host: '<token1..3>._domainkey',
      expectedValue: '3 条 AWS SES Easy DKIM CNAME 指向 <token>.dkim.amazonses.com（灰云 DNS Only）',
      observedValues: [],
      status: 'pending',
      hint: 'AWS SES Easy DKIM 的 3 个随机 Selector 需在 SES 控制台创建 Domain Identity 后获取，请通过 --dkim-selectors tok1,tok2,tok3 传入后再复检。',
    };
  }

  const expectedType = channel === 'resend_mvp' ? 'TXT' : 'CNAME';
  const expectedValue =
    channel === 'aws_ses_daily'
      ? selectors.map((s) => `${s}._domainkey -> ${s}.dkim.amazonses.com`).join('; ')
      : channel === 'resend_mvp'
        ? `${selectors.join(', ')}._domainkey TXT 包含 "p=<RSA公钥>"`
        : selectors.map((s) => `${s}._domainkey -> ${s}.dkim.mail.hostinger.com`).join('; ');

  const observedValues = [];
  const missing = [];
  const invalid = [];
  let validCount = 0;

  for (const sel of selectors) {
    const fqdn = `${sel}._domainkey.${domain}`;
    const [cnameRes, txtRes] = await Promise.all([
      safeLookup(() => dns.resolveCname(fqdn), []),
      safeLookup(() => dns.resolveTxt(fqdn), []),
    ]);
    const cnames = (cnameRes.value || []).map(normalizeHost).filter(Boolean);
    const txts = (txtRes.value || []).map((t) => String(t).trim()).filter(Boolean);

    if (cnames.length > 0) {
      const target = cnames[0];
      if (channel === 'aws_ses_daily') {
        const expectedTarget = `${sel}.dkim.amazonses.com`;
        if (target !== expectedTarget) {
          observedValues.push(`${sel}._domainkey CNAME ${target}（指向异常）`);
          invalid.push(`${sel}._domainkey 指向 ${target}（期望 ${expectedTarget}）`);
          continue;
        }
      } else if (channel === 'hostinger_transition') {
        if (!target.endsWith('.dkim.mail.hostinger.com')) {
          observedValues.push(`${sel}._domainkey CNAME ${target}（指向异常）`);
          invalid.push(`${sel}._domainkey 指向 ${target}`);
          continue;
        }
      }

      // 二次 DNS 解析：必须验证 CNAME 目标存在有效 DKIM 公钥 TXT（非 NXDOMAIN 且含非空 p=）
      const targetRes = await resolveCnameTargetTxt(target, dns);
      const validTargetTxt = targetRes.txts.find((t) => hasValidDkimPublicKey(t));

      if (validTargetTxt) {
        validCount += 1;
        observedValues.push(`${sel}._domainkey -> ${target} (DKIM 公钥有效)`);
      } else if (targetRes.txts.length === 0) {
        const reasonTag =
          targetRes.errorCode === 'ENOTFOUND' || targetRes.errorCode === 'NXDOMAIN'
            ? 'NXDOMAIN'
            : '目标无有效 TXT';
        observedValues.push(`${sel}._domainkey -> ${target} (${reasonTag})`);
        invalid.push(`${sel}._domainkey -> ${target}（目标解析失败：${reasonTag}，未找到有效 DKIM 公钥）`);
      } else {
        observedValues.push(`${sel}._domainkey -> ${target} (目标 TXT 缺少有效 p= 公钥)`);
        invalid.push(`${sel}._domainkey -> ${target}（目标 TXT 未包含有效非空 p= 公钥）`);
      }
    } else if (txts.length > 0) {
      const validTxt = txts.find((t) => hasValidDkimPublicKey(t));
      if (validTxt) {
        validCount += 1;
        observedValues.push(`${sel}._domainkey TXT (DKIM 公钥有效)`);
      } else {
        observedValues.push(`${sel}._domainkey TXT (缺少有效 p= 公钥)`);
        invalid.push(`${sel}._domainkey 的 TXT 记录缺少有效非空 p= 公钥`);
      }
    } else {
      missing.push(`${sel}._domainkey`);
    }
  }

  const hostLabel = selectors.length === 1 ? `${selectors[0]}._domainkey` : `{${selectors.join(',')}}._domainkey`;
  const base = {
    key: 'dkim',
    required: true,
    type: expectedType,
    host: hostLabel,
    expectedValue,
    observedValues,
  };

  if (missing.length > 0 || invalid.length > 0) {
    const reasons = [];
    if (selectors.length > 1) reasons.push(`有效 ${validCount}/${selectors.length} 条`);
    if (missing.length > 0) reasons.push(`缺失：${missing.join(', ')}`);
    if (invalid.length > 0) reasons.push(`失效/异常：${invalid.join('；')}`);
    const hasPlaceholderSesToken =
      channel === 'aws_ses_daily' && selectors.some((s) => !AWS_SES_EASY_DKIM_TOKEN_REGEX.test(s));
    const placeholderNote = hasPlaceholderSesToken
      ? ' 注意：AWS SES Easy DKIM 需使用控制台签发的 32 位小写字母数字 token，请勿使用 s1 等占位符。'
      : '';
    return {
      ...base,
      status: 'fail',
      hint: `DKIM 校验未通过（${reasons.join('；')}）。在 Cloudflare 添加 DKIM 记录时务必关闭橙云（设为灰云 DNS Only）。${placeholderNote}`,
    };
  }

  if (channel === 'aws_ses_daily' && selectors.length < 3) {
    return {
      ...base,
      status: 'pass',
      hint: `已验证 ${selectors.length}/3 条 Easy DKIM 记录（向下兼容）；建议补齐 AWS SES 签发的全部 3 个 token 以支持密钥自动轮换。`,
    };
  }

  return { ...base, status: 'pass' };
}

/**
 * 4. 检查 DMARC（分阶段 p=none -> p=quarantine -> p=reject）
 */
async function checkDmarc(domain, dns) {
  const fqdn = `_dmarc.${domain}`;
  const txts = await dns.resolveTxt(fqdn);
  const dmarcRecords = txts.filter((t) => /^v=DMARC1(?:\s*;|$)/i.test(t.trim()));

  const base = {
    key: 'dmarc',
    required: false,
    type: 'TXT',
    host: '_dmarc',
    expectedValue: `v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@${domain}`,
    observedValues: dmarcRecords,
  };

  if (dmarcRecords.length === 0) {
    return {
      ...base,
      status: 'warn',
      hint: `未检测到 _dmarc.${domain} 记录。建议先从观察期开始：v=DMARC1; p=none; rua=mailto:dmarc@${domain}，稳定 7–14 天后升级至 p=quarantine / p=reject。`,
    };
  }

  if (dmarcRecords.length > 1) {
    return {
      ...base,
      status: 'fail',
      hint: `检测到 ${dmarcRecords.length} 条重复的 DMARC 记录（RFC 7489 要求最多 1 条），请合并保留唯一记录。`,
    };
  }

  const tags = parseDmarcRecord(dmarcRecords[0]);
  const policy = (tags.p || '').toLowerCase();

  if (!['none', 'quarantine', 'reject'].includes(policy)) {
    return {
      ...base,
      status: 'fail',
      hint: `DMARC 记录缺少合法策略标签 p=（当前值："${tags.p || ''}"），需为 none / quarantine / reject 之一。`,
    };
  }

  if (policy === 'none') {
    const ruaHint = tags.rua ? '' : `，且建议补充 rua=mailto:dmarc@${domain} 收集对齐报告`;
    return {
      ...base,
      status: 'warn',
      hint: `当前 DMARC 处于观察期（p=none${ruaHint}）。发信切换完成并稳定观察 7–14 天后，请逐步收紧至 p=quarantine → p=reject。`,
    };
  }

  if (!tags.rua) {
    return {
      ...base,
      status: 'pass',
      hint: `DMARC 策略已生效（p=${policy}）；可选补充 rua=mailto:dmarc@${domain} 以便持续监控退信与伪造。`,
    };
  }

  return { ...base, status: 'pass' };
}

/**
 * 5. 检查 Custom MAIL FROM（AWS SES: bounce.<domain>；Resend: send.<domain>）
 */
async function checkMailFrom(domain, channel, region, mailFromSubdomain, dns) {
  const normalizedRegion = String(region || 'us-east-1').trim().toLowerCase();
  const sub =
    (mailFromSubdomain || '').trim().toLowerCase() ||
    (channel === 'resend_mvp' ? 'send' : 'bounce');
  const fqdn = `${sub}.${domain}`;
  const expectedMx = `feedback-smtp.${normalizedRegion}.amazonses.com`;

  const base = {
    key: 'mail_from',
    required: channel === 'resend_mvp',
    type: 'MX',
    host: sub,
    expectedValue: `MX 10 ${expectedMx} + TXT "v=spf1 include:amazonses.com ~all"`,
    observedValues: [],
  };

  if (channel === 'hostinger_transition') {
    return {
      ...base,
      status: 'pending',
      expectedValue: '切换至 AWS SES / Resend 时需配置 bounce.<domain> 或 send.<domain>',
      hint: '当前处于 Hostinger 过渡外发期，待确定切换至 AWS SES 或 Resend 后再配置 Custom MAIL FROM。',
    };
  }

  const [mxList, txtList] = await Promise.all([
    dns.resolveMx(fqdn),
    dns.resolveTxt(fqdn),
  ]);

  const observed = [
    ...mxList.map((m) => `MX ${m.priority} ${normalizeHost(m.exchange)}`),
    ...txtList.filter((t) => /^v=spf1(?:\s|$)/i.test(t.trim())).map((t) => `TXT ${t}`),
  ];
  base.observedValues = observed;

  const exactRegionMx = mxList.some((m) => normalizeHost(m.exchange) === expectedMx);
  const wrongRegionMx = mxList.find((m) => {
    const ex = normalizeHost(m.exchange);
    return /^feedback-smtp\.[a-z0-9-]+\.amazonses\.com$/i.test(ex) && ex !== expectedMx;
  });

  const spfRecords = txtList.filter((t) => /^v=spf1(?:\s|$)/i.test(t.trim()));
  const hasMultipleSpf = spfRecords.length > 1;
  const hasSesSpf =
    spfRecords.length === 1 && spfRecords[0].toLowerCase().includes('include:amazonses.com');

  if (exactRegionMx && hasSesSpf) {
    return { ...base, status: 'pass' };
  }

  if (wrongRegionMx && hasSesSpf) {
    return {
      ...base,
      status: 'warn',
      hint: `检测到 ${fqdn} 的 MX 指向 ${normalizeHost(wrongRegionMx.exchange)}，与当前配置的 AWS_SES_REGION（${normalizedRegion}，期望 ${expectedMx}）不一致，请修正为同区域 MX 后复检。`,
    };
  }

  const issues = [];
  if (wrongRegionMx) {
    issues.push(
      `MX 指向 ${normalizeHost(wrongRegionMx.exchange)}，与当前 AWS_SES_REGION（${normalizedRegion}，期望 ${expectedMx}）不一致`,
    );
  } else if (!exactRegionMx) {
    issues.push(`缺失 MX 10 ${expectedMx}`);
  }

  if (hasMultipleSpf) {
    issues.push(`检测到 ${spfRecords.length} 条重复的 v=spf1 TXT 记录，请合并为唯一一条`);
  } else if (!hasSesSpf) {
    issues.push('缺失 TXT "v=spf1 include:amazonses.com ~all"');
  }

  return {
    ...base,
    status: channel === 'resend_mvp' ? 'fail' : 'warn',
    hint:
      channel === 'resend_mvp'
        ? `Resend 依赖 ${fqdn} 完成退信与 SPF 校验：${issues.join('；')}。`
        : `推荐配置 Custom MAIL FROM（${fqdn}）以实现严格 SPF 对齐：${issues.join('；')}。`,
  };
}

/**
 * 综合计算域名健康等级（与 docs/design/bff-api-contracts.md 约定一致）：
 * - 任一 required 记录为 fail/pending，或出现明确配置错误（fail） -> red（禁止发信）
 * - 所有必需项通过，但存在 warn / pending 推荐项 -> yellow（可发信，建议补齐）
 * - 全部 5 项均为 pass -> green
 */
export function computeDnsHealth(records) {
  const hasRequiredProblem = records.some(
    (r) => r.required && (r.status === 'fail' || r.status === 'pending'),
  );
  const hasAnyFail = records.some((r) => r.status === 'fail');
  if (hasRequiredProblem || hasAnyFail) {
    return 'red';
  }
  const hasWarnOrPending = records.some((r) => r.status === 'warn' || r.status === 'pending');
  if (hasWarnOrPending) {
    return 'yellow';
  }
  return 'green';
}

/**
 * 巡检指定域名的完整邮箱 DNS 配置（MX / SPF / DKIM / DMARC / Custom MAIL FROM）
 */
export async function inspectDomainDns({
  domain: rawDomain,
  outboundChannel = 'aws_ses_daily',
  region = 'us-east-1',
  dkimSelectors = [],
  mailFromSubdomain = '',
  resolvers = DEFAULT_RESOLVERS,
  dnsAdapter = null,
} = {}) {
  const domain = normalizeDomain(rawDomain);
  if (!SUPPORTED_CHANNELS.includes(outboundChannel)) {
    throw new Error(
      `不支持的出站通道 "${outboundChannel}"，可选值：${SUPPORTED_CHANNELS.join(', ')}`,
    );
  }

  const dns = dnsAdapter || createNodeDnsAdapter(resolvers);
  const normalizedRegion = String(region || 'us-east-1').trim().toLowerCase();

  const [mx, spf, dkim, dmarc, mailFrom] = await Promise.all([
    checkMx(domain, dns),
    checkSpf(domain, outboundChannel, dns),
    checkDkim(domain, outboundChannel, dkimSelectors, dns),
    checkDmarc(domain, dns),
    checkMailFrom(domain, outboundChannel, normalizedRegion, mailFromSubdomain, dns),
  ]);

  const records = [mx, spf, dkim, dmarc, mailFrom];
  const dnsHealth = computeDnsHealth(records);
  const summary = {
    pass: records.filter((r) => r.status === 'pass').length,
    warn: records.filter((r) => r.status === 'warn').length,
    fail: records.filter((r) => r.status === 'fail').length,
    pending: records.filter((r) => r.status === 'pending').length,
    total: records.length,
  };

  return {
    domain,
    outboundChannel,
    region: normalizedRegion,
    mailFromSubdomain:
      (mailFromSubdomain || '').trim().toLowerCase() ||
      (outboundChannel === 'resend_mvp' ? 'send' : 'bounce'),
    dnsHealth,
    sendingEnabled: dnsHealth !== 'red',
    summary,
    records,
    checkedAt: new Date().toISOString(),
  };
}
