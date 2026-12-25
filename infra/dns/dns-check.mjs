#!/usr/bin/env node
/**
 * SpaceY-OS 多域名邮箱 DNS 自动化巡检 CLI（T4 / EMAIL-5）
 *
 * 检查目标域名的 MX / SPF / DKIM / DMARC / Custom MAIL FROM 解析状态，
 * 输出人类可读的通过/缺失报告，或供 Next.js BFF 直接消费的 JSON 报告。
 */

import { inspectDomainDns, SUPPORTED_CHANNELS } from './lib/dns-inspector.mjs';

function printHelp() {
  console.log(`用法：
  node infra/dns/dns-check.mjs --domain <domain> [选项]

选项：
  -d, --domain <domain>            待巡检域名（必填，可重复指定多个域名）
  -c, --channel <channel>          出站中继模式（默认：aws_ses_daily）
                                   可选：${SUPPORTED_CHANNELS.join(' | ')}
  -r, --region <aws-region>        AWS SES / Resend 区域（默认：us-east-1）
  -k, --dkim-selectors <s1,s2,s3>  逗号分隔的 DKIM Selector 列表
                                   （AWS SES 传入 3 个 Easy DKIM token；Resend 默认 resend）
  -m, --mail-from <subdomain>      Custom MAIL FROM 子域前缀
                                   （AWS SES 默认 bounce；Resend 默认 send）
      --resolver <ip1,ip2>         指定公共 DNS 解析器（默认：1.1.1.1,8.8.8.8）
      --json                       输出与 BFF 契约对齐的结构化 JSON
      --strict                     严格模式：存在 warn/pending（黄灯）也返回非零退出码
      --no-color                   关闭终端 ANSI 配色
  -h, --help                       显示此帮助信息

退出码：
  0  全部绿灯（或非 strict 模式下为黄灯）
  1  命令行参数错误或 DNS 网络查询异常
  2  存在红灯阻断项（或 strict 模式下存在黄灯）

示例：
  # 检查 skotor.com 当前 Hostinger 过渡状态
  node infra/dns/dns-check.mjs --domain skotor.com --channel hostinger_transition

  # 检查准备切换 AWS SES 后的完整状态（传入 3 个 Easy DKIM token）
  node infra/dns/dns-check.mjs --domain skotor.com --channel aws_ses_daily \\
    --region us-east-1 --dkim-selectors token1,token2,token3

  # 检查 Resend MVP 过渡配置并输出 JSON
  node infra/dns/dns-check.mjs --domain skotor.com --channel resend_mvp --json
`);
}

function parseArgs(argv) {
  const opts = {
    domains: [],
    channel: 'aws_ses_daily',
    region: 'us-east-1',
    dkimSelectors: [],
    mailFrom: '',
    resolvers: ['1.1.1.1', '8.8.8.8'],
    json: false,
    strict: false,
    color: process.stdout.isTTY !== false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '-d':
      case '--domain':
        opts.domains.push(argv[++i]);
        break;
      case '-c':
      case '--channel':
        opts.channel = argv[++i];
        break;
      case '-r':
      case '--region':
        opts.region = argv[++i];
        break;
      case '-k':
      case '--dkim-selectors':
        opts.dkimSelectors = (argv[++i] || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case '-m':
      case '--mail-from':
        opts.mailFrom = argv[++i] || '';
        break;
      case '--resolver':
        opts.resolvers = (argv[++i] || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case '--json':
        opts.json = true;
        break;
      case '--strict':
        opts.strict = true;
        break;
      case '--no-color':
        opts.color = false;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

function colorize(text, code, enabled) {
  if (!enabled) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

function formatStatus(status, color) {
  switch (status) {
    case 'pass':
      return colorize('PASS   ', '32', color);
    case 'warn':
      return colorize('WARN   ', '33', color);
    case 'pending':
      return colorize('PENDING', '36', color);
    case 'fail':
    default:
      return colorize('FAIL   ', '31', color);
  }
}

function formatHealth(health, color) {
  switch (health) {
    case 'green':
      return colorize('GREEN（全部就绪，可正常收发）', '32;1', color);
    case 'yellow':
      return colorize('YELLOW（核心项通过，建议补齐推荐项）', '33;1', color);
    case 'red':
    default:
      return colorize('RED（存在阻断项，暂不建议开启外发）', '31;1', color);
  }
}

function printHumanReport(report, color) {
  console.log('==============================================================================');
  console.log(`域名 DNS 巡检报告：${report.domain}`);
  console.log(`出站模式：${report.outboundChannel} | Region：${report.region} | 检查时间：${report.checkedAt}`);
  console.log(`健康等级：${formatHealth(report.dnsHealth, color)} | 允许发信：${report.sendingEnabled ? '是' : '否'}`);
  console.log('------------------------------------------------------------------------------');
  console.log('状态     | 级别 | 项        | 类型  | 主机名                   | 实际解析值');
  console.log('------------------------------------------------------------------------------');

  for (const rec of report.records) {
    const level = rec.required ? '必需' : '推荐';
    const keyPad = rec.key.padEnd(9, ' ');
    const typePad = rec.type.padEnd(5, ' ');
    const hostPad = rec.host.slice(0, 24).padEnd(24, ' ');
    const observed = rec.observedValues.length > 0 ? rec.observedValues.join(' ; ') : '（未解析到记录）';
    console.log(`${formatStatus(rec.status, color)} | ${level} | ${keyPad} | ${typePad} | ${hostPad} | ${observed}`);
    if (rec.hint) {
      console.log(`         -> 建议：${rec.hint}`);
    }
  }

  console.log('------------------------------------------------------------------------------');
  console.log(
    `汇总：PASS=${report.summary.pass} | WARN=${report.summary.warn} | PENDING=${report.summary.pending} | FAIL=${report.summary.fail}`,
  );
  console.log('==============================================================================');
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    printHelp();
    process.exit(1);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.domains.length === 0) {
    console.error('[ERROR] 请至少通过 --domain 指定一个待巡检域名。');
    printHelp();
    process.exit(1);
  }

  const reports = [];
  for (const domain of opts.domains) {
    try {
      const report = await inspectDomainDns({
        domain,
        outboundChannel: opts.channel,
        region: opts.region,
        dkimSelectors: opts.dkimSelectors,
        mailFromSubdomain: opts.mailFrom,
        resolvers: opts.resolvers,
      });
      reports.push(report);
    } catch (err) {
      console.error(`[ERROR] 巡检域名 "${domain}" 失败：${err.message}`);
      process.exit(1);
    }
  }

  if (opts.json) {
    const payload = reports.length === 1 ? reports[0] : { reports };
    console.log(JSON.stringify(payload, null, 2));
  } else {
    for (const report of reports) {
      printHumanReport(report, opts.color);
    }
  }

  const hasRed = reports.some((r) => r.dnsHealth === 'red');
  const hasYellow = reports.some((r) => r.dnsHealth === 'yellow');
  if (hasRed || (opts.strict && hasYellow)) {
    process.exit(2);
  }
}

main();
