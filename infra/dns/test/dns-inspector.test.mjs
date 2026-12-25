import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  inspectDomainDns,
  normalizeDomain,
  estimateSpfLookups,
  parseDmarcRecord,
  computeDnsHealth,
} from '../lib/dns-inspector.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../dns-check.mjs');

function createMockDns(fixtures = {}) {
  const mxMap = fixtures.mx || {};
  const txtMap = fixtures.txt || {};
  const cnameMap = fixtures.cname || {};
  return {
    async resolveMx(host) {
      return mxMap[host.toLowerCase()] || [];
    },
    async resolveTxt(host) {
      return txtMap[host.toLowerCase()] || [];
    },
    async resolveCname(host) {
      return cnameMap[host.toLowerCase()] || [];
    },
  };
}

test('normalizeDomain 正确清洗大小写、空白与尾部根点，并拒绝非法域名', () => {
  assert.equal(normalizeDomain('  SKOTOR.COM.  '), 'skotor.com');
  assert.equal(normalizeDomain('news.brand-a.io'), 'news.brand-a.io');
  assert.throws(() => normalizeDomain('invalid_domain'));
  assert.throws(() => normalizeDomain('localhost'));
});

test('estimateSpfLookups 与 parseDmarcRecord 准确解析机制数与标签', () => {
  assert.equal(
    estimateSpfLookups('v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all'),
    2,
  );
  assert.equal(
    estimateSpfLookups('v=spf1 a mx include:a.com include:b.com ip4:1.2.3.4 -all'),
    4,
  );
  const dmarc = parseDmarcRecord('v=DMARC1; p=quarantine; pct=50; rua=mailto:dmarc@skotor.com');
  assert.equal(dmarc.v, 'DMARC1');
  assert.equal(dmarc.p, 'quarantine');
  assert.equal(dmarc.pct, '50');
  assert.equal(dmarc.rua, 'mailto:dmarc@skotor.com');
});

test('AWS SES 全配齐域名返回 green 且 sendingEnabled=true', async () => {
  const dns = createMockDns({
    mx: {
      'skotor.com': [
        { priority: 38, exchange: 'route1.mx.cloudflare.net' },
        { priority: 58, exchange: 'route3.mx.cloudflare.net' },
        { priority: 69, exchange: 'route2.mx.cloudflare.net' },
      ],
      'bounce.skotor.com': [
        { priority: 10, exchange: 'feedback-smtp.us-east-1.amazonses.com' },
      ],
    },
    txt: {
      'skotor.com': ['v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all'],
      '_dmarc.skotor.com': ['v=DMARC1; p=reject; pct=100; rua=mailto:dmarc@skotor.com'],
      'bounce.skotor.com': ['v=spf1 include:amazonses.com ~all'],
    },
    cname: {
      'tok1._domainkey.skotor.com': ['tok1.dkim.amazonses.com'],
      'tok2._domainkey.skotor.com': ['tok2.dkim.amazonses.com'],
      'tok3._domainkey.skotor.com': ['tok3.dkim.amazonses.com'],
    },
  });

  const report = await inspectDomainDns({
    domain: 'skotor.com',
    outboundChannel: 'aws_ses_daily',
    region: 'us-east-1',
    dkimSelectors: ['tok1', 'tok2', 'tok3'],
    dnsAdapter: dns,
  });

  assert.equal(report.dnsHealth, 'green');
  assert.equal(report.sendingEnabled, true);
  assert.equal(report.summary.pass, 5);
  assert.equal(report.summary.fail, 0);
  assert.equal(report.records.every((r) => r.status === 'pass'), true);
});

test('Resend MVP 全配齐域名（DMARC 观察期 p=none）返回 yellow 且允许发信', async () => {
  const dns = createMockDns({
    mx: {
      'brand2.com': [
        { priority: 10, exchange: 'route1.mx.cloudflare.net' },
        { priority: 20, exchange: 'route2.mx.cloudflare.net' },
      ],
      'send.brand2.com': [
        { priority: 10, exchange: 'feedback-smtp.us-east-1.amazonses.com' },
      ],
    },
    txt: {
      'brand2.com': ['v=spf1 include:_spf.mx.cloudflare.net include:amazonses.com ~all'],
      'resend._domainkey.brand2.com': ['p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC1234567890abcdefghijklmnop'],
      'send.brand2.com': ['v=spf1 include:amazonses.com ~all'],
      '_dmarc.brand2.com': ['v=DMARC1; p=none; rua=mailto:dmarc@brand2.com'],
    },
  });

  const report = await inspectDomainDns({
    domain: 'brand2.com',
    outboundChannel: 'resend_mvp',
    region: 'us-east-1',
    dnsAdapter: dns,
  });

  assert.equal(report.dnsHealth, 'yellow');
  assert.equal(report.sendingEnabled, true);
  assert.equal(report.records.find((r) => r.key === 'dkim').status, 'pass');
  assert.equal(report.records.find((r) => r.key === 'mail_from').status, 'pass');
  assert.equal(report.records.find((r) => r.key === 'dmarc').status, 'warn');
});

test('skotor.com 当前 Hostinger 过渡态（CF MX + Hostinger SPF/DKIM + DMARC p=none）巡检准确识别', async () => {
  const dns = createMockDns({
    mx: {
      'skotor.com': [
        { priority: 38, exchange: 'route1.mx.cloudflare.net' },
        { priority: 58, exchange: 'route3.mx.cloudflare.net' },
        { priority: 69, exchange: 'route2.mx.cloudflare.net' },
      ],
    },
    txt: {
      'skotor.com': ['v=spf1 include:_spf.mx.cloudflare.net include:_spf.mail.hostinger.com ~all'],
      '_dmarc.skotor.com': ['v=DMARC1; p=none'],
    },
    cname: {
      'hostingermail-a._domainkey.skotor.com': ['hostingermail-a.dkim.mail.hostinger.com'],
      'hostingermail-b._domainkey.skotor.com': ['hostingermail-b.dkim.mail.hostinger.com'],
      'hostingermail-c._domainkey.skotor.com': ['hostingermail-c.dkim.mail.hostinger.com'],
    },
  });

  // 在过渡模式下：核心项全通过，整体 yellow
  const transReport = await inspectDomainDns({
    domain: 'skotor.com',
    outboundChannel: 'hostinger_transition',
    dnsAdapter: dns,
  });
  assert.equal(transReport.dnsHealth, 'yellow');
  assert.equal(transReport.sendingEnabled, true);
  assert.equal(transReport.records.find((r) => r.key === 'mx').status, 'pass');
  assert.equal(transReport.records.find((r) => r.key === 'spf').status, 'pass');
  assert.equal(transReport.records.find((r) => r.key === 'dkim').status, 'pass');

  // 按 AWS SES 目标模式检查：识别缺失 amazonses SPF & DKIM pending，返回 red 阻止误切
  const sesReport = await inspectDomainDns({
    domain: 'skotor.com',
    outboundChannel: 'aws_ses_daily',
    dnsAdapter: dns,
  });
  assert.equal(sesReport.dnsHealth, 'red');
  assert.equal(sesReport.sendingEnabled, false);
  assert.equal(sesReport.records.find((r) => r.key === 'spf').status, 'fail');
  assert.equal(sesReport.records.find((r) => r.key === 'dkim').status, 'pending');
});

test('重复 SPF 记录与缺失 MX 均触发红灯阻断', async () => {
  const dns = createMockDns({
    mx: {},
    txt: {
      'broken.example.com': [
        'v=spf1 include:_spf.mx.cloudflare.net ~all',
        'v=spf1 include:amazonses.com ~all',
      ],
    },
  });

  const report = await inspectDomainDns({
    domain: 'broken.example.com',
    outboundChannel: 'aws_ses_daily',
    dkimSelectors: ['a1', 'a2', 'a3'],
    dnsAdapter: dns,
  });

  assert.equal(report.dnsHealth, 'red');
  assert.equal(report.sendingEnabled, false);
  const spf = report.records.find((r) => r.key === 'spf');
  assert.equal(spf.status, 'fail');
  assert.match(spf.hint, /重复/);
  assert.equal(report.records.find((r) => r.key === 'mx').status, 'fail');
  assert.equal(report.records.find((r) => r.key === 'dkim').status, 'fail');
});

test('computeDnsHealth 遵循 BFF 契约红黄绿判定规则', () => {
  assert.equal(
    computeDnsHealth([
      { key: 'mx', required: true, status: 'pass' },
      { key: 'spf', required: true, status: 'pass' },
      { key: 'dkim', required: true, status: 'pass' },
      { key: 'dmarc', required: false, status: 'pass' },
      { key: 'mail_from', required: false, status: 'pass' },
    ]),
    'green',
  );
  assert.equal(
    computeDnsHealth([
      { key: 'mx', required: true, status: 'pass' },
      { key: 'spf', required: true, status: 'pass' },
      { key: 'dkim', required: true, status: 'pass' },
      { key: 'dmarc', required: false, status: 'warn' },
      { key: 'mail_from', required: false, status: 'pending' },
    ]),
    'yellow',
  );
  assert.equal(
    computeDnsHealth([
      { key: 'mx', required: true, status: 'pass' },
      { key: 'spf', required: true, status: 'pass' },
      { key: 'dkim', required: true, status: 'pending' },
      { key: 'dmarc', required: false, status: 'pass' },
      { key: 'mail_from', required: false, status: 'pass' },
    ]),
    'red',
  );
});

test('CLI --help 正常退出 0 且输出用法说明', async () => {
  const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, '--help']);
  assert.match(stdout, /--domain/);
  assert.match(stdout, /aws_ses_daily/);
  assert.match(stdout, /resend_mvp/);
});

test('CLI 缺少 --domain 时返回退出码 1', async () => {
  await assert.rejects(
    () => execFileAsync(process.execPath, [CLI_PATH]),
    (err) => err.code === 1 && /请至少通过 --domain/.test(err.stderr),
  );
});
