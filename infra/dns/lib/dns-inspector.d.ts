export type DnsHealthLevel = 'red' | 'yellow' | 'green';
export type DnsRecordStatus = 'pass' | 'warn' | 'fail' | 'pending';
export type OutboundChannel = 'aws_ses_daily' | 'resend_mvp' | 'hostinger_transition';

export interface DnsRecordCheck {
  key: 'mx' | 'spf' | 'dkim' | 'dmarc' | 'mail_from';
  required: boolean;
  type: 'MX' | 'TXT' | 'CNAME';
  host: string;
  expectedValue: string;
  observedValues: string[];
  status: DnsRecordStatus;
  hint?: string;
}

export interface DnsAdapter {
  resolveMx(hostname: string): Promise<Array<{ priority: number; exchange: string }>>;
  resolveTxt(hostname: string): Promise<string[]>;
  resolveCname(hostname: string): Promise<string[]>;
}

export interface InspectDomainDnsOptions {
  domain: string;
  outboundChannel?: OutboundChannel;
  region?: string;
  dkimSelectors?: string[];
  mailFromSubdomain?: string;
  resolvers?: string[];
  dnsAdapter?: DnsAdapter | null;
}

export interface DnsInspectionReport {
  domain: string;
  outboundChannel: OutboundChannel;
  region: string;
  mailFromSubdomain: string;
  dnsHealth: DnsHealthLevel;
  sendingEnabled: boolean;
  summary: {
    pass: number;
    warn: number;
    fail: number;
    pending: number;
    total: number;
  };
  records: DnsRecordCheck[];
  checkedAt: string;
}

export const SUPPORTED_CHANNELS: OutboundChannel[];
export function normalizeDomain(raw: string): string;
export function hasValidDkimPublicKey(txt: string): boolean;
export function createNodeDnsAdapter(servers?: string[]): DnsAdapter;
export function estimateSpfLookups(spfRecord: string): number;
export function parseDmarcRecord(txt: string): Record<string, string>;
export function computeDnsHealth(records: DnsRecordCheck[]): DnsHealthLevel;
export function inspectDomainDns(options: InspectDomainDnsOptions): Promise<DnsInspectionReport>;
