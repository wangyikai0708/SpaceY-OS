import type { DnsRecordCheck, DomainItem, OutboundChannel } from '@/lib/contracts';

export const AWS_SES_EASY_DKIM_TOKEN_REGEX = /^[a-z0-9]{32}$/;
export const GENERIC_DKIM_SELECTOR_REGEX = /^[a-z0-9._-]{1,63}$/;

export function isValidAwsSesDkimToken(token: string): boolean {
  return AWS_SES_EASY_DKIM_TOKEN_REGEX.test(token.trim().toLowerCase());
}

/**
 * Normalizes a DKIM selector / AWS SES Easy DKIM token input.
 * Supports pasting a raw 32-char token, `<token>._domainkey`, `<token>._domainkey.example.com`,
 * or `<token>.dkim.amazonses.com`.
 */
export function normalizeDkimTokenInput(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (!cleaned) return '';

  const domainkeyMatch = /^([a-z0-9._-]+)\._domainkey(?:\..+)?$/.exec(cleaned);
  if (domainkeyMatch?.[1]) {
    return domainkeyMatch[1];
  }

  const sesTargetMatch = /^([a-z0-9._-]+)\.dkim\.amazonses\.com$/.exec(cleaned);
  if (sesTargetMatch?.[1]) {
    return sesTargetMatch[1];
  }

  return cleaned;
}

export function normalizeDkimSelectors(
  selectors?: string[] | null,
  legacySelector?: string | null,
): string[] {
  const rawList =
    selectors !== undefined && selectors !== null
      ? selectors
      : legacySelector?.trim()
        ? [legacySelector]
        : [];

  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of rawList) {
    const normalized = normalizeDkimTokenInput(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

export function getDefaultMailFromSubdomain(channel: OutboundChannel): string {
  return channel === 'resend_mvp' ? 'send' : 'bounce';
}

export const DNS_RECORD_LABELS: Record<DnsRecordCheck['key'], string> = {
  mx: 'MX 入站路由',
  spf: 'SPF 发信授权',
  dkim: 'DKIM 签名公钥',
  dmarc: 'DMARC 策略',
  mail_from: 'Custom MAIL FROM',
};

export interface DomainDnsLockSummary {
  failedRequiredRecords: DnsRecordCheck[];
  failedRequiredLabels: string[];
  recommendedIssueRecords: DnsRecordCheck[];
  recommendedIssueLabels: string[];
  lockedByDns: boolean;
  lockedBySwitch: boolean;
}

export function summarizeDomainDnsLockState(
  domain: Pick<DomainItem, 'dnsHealth' | 'sendingEnabled' | 'records'>,
): DomainDnsLockSummary {
  const failedRequiredRecords = domain.records.filter(
    (r) => r.required && (r.status === 'fail' || r.status === 'pending'),
  );
  const recommendedIssueRecords = domain.records.filter(
    (r) => !r.required && (r.status === 'warn' || r.status === 'pending' || r.status === 'fail'),
  );
  const lockedByDns = domain.dnsHealth === 'red';
  const lockedBySwitch = domain.dnsHealth !== 'red' && !domain.sendingEnabled;

  return {
    failedRequiredRecords,
    failedRequiredLabels: failedRequiredRecords.map((r) => DNS_RECORD_LABELS[r.key]),
    recommendedIssueRecords,
    recommendedIssueLabels: recommendedIssueRecords.map((r) => DNS_RECORD_LABELS[r.key]),
    lockedByDns,
    lockedBySwitch,
  };
}
