import { gunzipSync, inflateRawSync } from 'node:zlib';
import { hasRenderableEmailBody, plainTextToSafeHtml } from '@/lib/sanitize/mail-html';
import { htmlToPlainText, sanitizeEmailHtmlServer } from '@/lib/server/sanitize-html';

export interface JmapBodyPart {
  partId?: string | null;
  blobId?: string | null;
  size?: number | null;
  name?: string | null;
  type?: string | null;
  charset?: string | null;
  disposition?: string | null;
  cid?: string | null;
  subParts?: JmapBodyPart[] | null;
}

export interface JmapBodyValue {
  value?: string;
  isEncodingProblem?: boolean;
  isTruncated?: boolean;
}

export interface JmapBodySourceEmail {
  htmlBody?: JmapBodyPart[] | null;
  textBody?: JmapBodyPart[] | null;
  bodyStructure?: JmapBodyPart | null;
  bodyValues?: Record<string, JmapBodyValue> | null;
  attachments?: JmapBodyPart[] | null;
  preview?: string | null;
}

export interface ResolvedEmailBody {
  sanitizedHtml: string;
  plainText: string;
  blockedRemoteImageCount: number;
  totalRemoteImageCount: number;
}

export interface DmarcReportRecord {
  sourceIp: string;
  count: number;
  disposition: string;
  dkim: string;
  spf: string;
  headerFrom: string;
}

export interface DmarcReportSummary {
  orgName: string;
  reportEmail: string;
  reportId: string;
  dateBegin: string;
  dateEnd: string;
  domain: string;
  policy: string;
  subdomainPolicy: string;
  adkim: string;
  aspf: string;
  pct: string;
  totalMessages: number;
  passMessages: number;
  records: DmarcReportRecord[];
}

const MAX_INLINE_CID_IMAGES = 12;
const MAX_INLINE_CID_BYTES = 2 * 1024 * 1024;
const MAX_FALLBACK_TEXT_PART_BYTES = 256 * 1024;
const MAX_DMARC_COMPRESSED_BYTES = 256 * 1024;
const MAX_DMARC_UNCOMPRESSED_BYTES = 512 * 1024;
const MAX_DMARC_DISPLAY_RECORDS = 50;

const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
]);

const READABLE_FALLBACK_TEXT_TYPES = new Set([
  'text/html',
  'text/plain',
  'text/xml',
  'application/xml',
  'text/calendar',
  'text/csv',
  'text/rfc822-headers',
  'message/delivery-status',
  'message/disposition-notification',
]);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeMimeType(type?: string | null): string {
  return (type ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

function normalizeCid(cid?: string | null): string {
  return (cid ?? '').trim().replace(/^<|>$/g, '').trim().toLowerCase();
}

function collectBodyStructureParts(
  root: JmapBodyPart | null | undefined,
  acc: JmapBodyPart[] = [],
): JmapBodyPart[] {
  if (!root) return acc;
  acc.push(root);
  if (Array.isArray(root.subParts)) {
    for (const sub of root.subParts) {
      collectBodyStructureParts(sub, acc);
    }
  }
  return acc;
}

/**
 * Safely extracts the first file entry from a ZIP archive using Central Directory
 * metadata (supporting both standard headers and data-descriptor bit 3 ZIPs),
 * enforcing strict uncompressed size bounds to guard against zip bombs.
 */
export function extractFirstZipEntrySafe(
  zipBuffer: Uint8Array,
  maxUncompressedBytes = MAX_DMARC_UNCOMPRESSED_BYTES,
): { filename: string; data: Uint8Array } | null {
  const buf = Buffer.from(zipBuffer);
  if (buf.length < 30 || buf.length > MAX_DMARC_COMPRESSED_BYTES) return null;

  // Locate End of Central Directory record (0x06054b50) scanning backwards from the end
  const minEocdOffset = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocdOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  let compressionMethod = 0;
  let compressedSize = 0;
  let uncompressedSize = 0;
  let localHeaderOffset = 0;
  let entryName = '';

  if (eocdOffset >= 0) {
    const cdSize = buf.readUInt32LE(eocdOffset + 12);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);
    if (cdOffset + 46 > buf.length || cdOffset + cdSize > buf.length) return null;
    if (buf.readUInt32LE(cdOffset) !== 0x02014b50) return null;

    compressionMethod = buf.readUInt16LE(cdOffset + 10);
    compressedSize = buf.readUInt32LE(cdOffset + 20);
    uncompressedSize = buf.readUInt32LE(cdOffset + 24);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    localHeaderOffset = buf.readUInt32LE(cdOffset + 42);
    if (cdOffset + 46 + nameLen > buf.length) return null;
    entryName = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
  } else {
    // Fallback to direct Local File Header at offset 0
    if (buf.readUInt32LE(0) !== 0x04034b50) return null;
    compressionMethod = buf.readUInt16LE(8);
    compressedSize = buf.readUInt32LE(18);
    uncompressedSize = buf.readUInt32LE(22);
    const nameLen = buf.readUInt16LE(26);
    if (30 + nameLen > buf.length) return null;
    entryName = buf.subarray(30, 30 + nameLen).toString('utf8');
    localHeaderOffset = 0;
  }

  if (uncompressedSize > maxUncompressedBytes) return null;
  if (localHeaderOffset + 30 > buf.length) return null;
  if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) return null;

  const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
  const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataStart > buf.length || dataEnd > buf.length || dataEnd < dataStart) return null;

  const compressedSlice = buf.subarray(dataStart, dataEnd);
  try {
    if (compressionMethod === 0) {
      if (compressedSlice.length > maxUncompressedBytes) return null;
      return { filename: entryName, data: new Uint8Array(compressedSlice) };
    }
    if (compressionMethod === 8) {
      const inflated = inflateRawSync(compressedSlice, { maxOutputLength: maxUncompressedBytes });
      return { filename: entryName, data: new Uint8Array(inflated) };
    }
    return null;
  } catch {
    return null;
  }
}

export function extractGzipSafe(
  gzBuffer: Uint8Array,
  maxUncompressedBytes = MAX_DMARC_UNCOMPRESSED_BYTES,
): Uint8Array | null {
  if (gzBuffer.byteLength === 0 || gzBuffer.byteLength > MAX_DMARC_COMPRESSED_BYTES) return null;
  try {
    const out = gunzipSync(Buffer.from(gzBuffer), { maxOutputLength: maxUncompressedBytes });
    return new Uint8Array(out);
  } catch {
    return null;
  }
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function matchXmlBlock(xml: string, tagName: string): string | null {
  const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-z0-9_-]+:)?${tagName}>`, 'i');
  const m = re.exec(xml);
  return m ? m[1] : null;
}

function matchXmlText(xml: string, tagName: string): string {
  const inner = matchXmlBlock(xml, tagName);
  if (!inner) return '';
  return decodeXmlEntities(inner.replace(/<[^>]+>/g, ''));
}

function formatUnixTimestampUtc(rawSeconds: string): string {
  const n = Number(rawSeconds);
  if (!Number.isFinite(n) || n <= 0) return rawSeconds || '-';
  return new Date(n * 1000).toISOString().replace('T', ' ').replace('.000Z', ' UTC');
}

/**
 * Parses an RFC 7489 DMARC aggregate report XML document without external entity expansion.
 */
export function parseDmarcAggregateReportXml(xmlText: string): DmarcReportSummary | null {
  if (!xmlText || !/<(?:[a-z0-9_-]+:)?feedback(?:\s|>)/i.test(xmlText)) {
    return null;
  }
  const metadata = matchXmlBlock(xmlText, 'report_metadata');
  const policyBlock = matchXmlBlock(xmlText, 'policy_published');
  if (!metadata || !policyBlock) {
    return null;
  }

  const dateRange = matchXmlBlock(metadata, 'date_range') ?? '';
  const orgName = matchXmlText(metadata, 'org_name') || 'Unknown';
  const reportEmail = matchXmlText(metadata, 'email');
  const reportId = matchXmlText(metadata, 'report_id') || '-';
  const dateBegin = formatUnixTimestampUtc(matchXmlText(dateRange, 'begin'));
  const dateEnd = formatUnixTimestampUtc(matchXmlText(dateRange, 'end'));

  const domain = matchXmlText(policyBlock, 'domain') || '-';
  const policy = matchXmlText(policyBlock, 'p') || '-';
  const subdomainPolicy = matchXmlText(policyBlock, 'sp') || policy;
  const adkim = matchXmlText(policyBlock, 'adkim') || 'r';
  const aspf = matchXmlText(policyBlock, 'aspf') || 'r';
  const pct = matchXmlText(policyBlock, 'pct') || '100';

  const recordRegex = /<(?:[a-z0-9_-]+:)?record(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?record>/gi;
  const records: DmarcReportRecord[] = [];
  let totalMessages = 0;
  let passMessages = 0;

  let m: RegExpExecArray | null;
  while ((m = recordRegex.exec(xmlText)) !== null) {
    const recBlock = m[1] ?? '';
    const row = matchXmlBlock(recBlock, 'row') ?? '';
    const policyEval = matchXmlBlock(row, 'policy_evaluated') ?? '';
    const identifiers = matchXmlBlock(recBlock, 'identifiers') ?? '';

    const sourceIp = matchXmlText(row, 'source_ip') || '-';
    const countRaw = Number.parseInt(matchXmlText(row, 'count'), 10);
    const count = Number.isFinite(countRaw) && countRaw >= 0 ? countRaw : 0;
    const disposition = matchXmlText(policyEval, 'disposition') || 'none';
    const dkim = matchXmlText(policyEval, 'dkim') || 'none';
    const spf = matchXmlText(policyEval, 'spf') || 'none';
    const headerFrom = matchXmlText(identifiers, 'header_from') || domain;

    totalMessages += count;
    if (dkim.toLowerCase() === 'pass' || spf.toLowerCase() === 'pass') {
      passMessages += count;
    }

    records.push({
      sourceIp,
      count,
      disposition,
      dkim,
      spf,
      headerFrom,
    });
  }

  return {
    orgName,
    reportEmail,
    reportId,
    dateBegin,
    dateEnd,
    domain,
    policy,
    subdomainPolicy,
    adkim,
    aspf,
    pct,
    totalMessages,
    passMessages,
    records,
  };
}

export function renderDmarcReportSummary(
  summary: DmarcReportSummary,
  attachmentFilename: string,
): { html: string; plainText: string } {
  const passRate =
    summary.totalMessages > 0
      ? `${Math.round((summary.passMessages / summary.totalMessages) * 100)}%`
      : '—';
  const displayedRecords = summary.records.slice(0, MAX_DMARC_DISPLAY_RECORDS);
  const hiddenCount = Math.max(0, summary.records.length - displayedRecords.length);

  const rowsHtml =
    displayedRecords.length > 0
      ? displayedRecords
          .map(
            (r) => `<tr>
  <td><code>${escapeHtml(r.sourceIp)}</code></td>
  <td>${escapeHtml(r.headerFrom)}</td>
  <td style="text-align:right;">${r.count}</td>
  <td>${escapeHtml(r.dkim)}</td>
  <td>${escapeHtml(r.spf)}</td>
  <td>${escapeHtml(r.disposition)}</td>
</tr>`,
          )
          .join('\n')
      : `<tr><td colspan="6">无投递记录明细</td></tr>`;

  const html = `<div>
  <p><strong>DMARC 聚合报告摘要</strong>（原始邮件为纯附件格式，已自动解析附件 <code>${escapeHtml(attachmentFilename)}</code>；完整 XML 报告可在下方下载）</p>
  <table border="1" style="width:100%;margin-bottom:14px;">
    <tbody>
      <tr><th style="text-align:left;width:140px;">报告域名</th><td><code>${escapeHtml(summary.domain)}</code></td></tr>
      <tr><th style="text-align:left;">报告提交方</th><td>${escapeHtml(summary.orgName)}${summary.reportEmail ? ` (${escapeHtml(summary.reportEmail)})` : ''}</td></tr>
      <tr><th style="text-align:left;">报告编号</th><td><code>${escapeHtml(summary.reportId)}</code></td></tr>
      <tr><th style="text-align:left;">统计周期</th><td>${escapeHtml(summary.dateBegin)} ~ ${escapeHtml(summary.dateEnd)}</td></tr>
      <tr><th style="text-align:left;">发布策略</th><td><code>p=${escapeHtml(summary.policy)}; sp=${escapeHtml(summary.subdomainPolicy)}; adkim=${escapeHtml(summary.adkim)}; aspf=${escapeHtml(summary.aspf)}; pct=${escapeHtml(summary.pct)}</code></td></tr>
      <tr><th style="text-align:left;">验签汇总</th><td>共 <strong>${summary.totalMessages}</strong> 封邮件，DMARC 对齐通过 <strong>${summary.passMessages}</strong> 封（${escapeHtml(passRate)}）</td></tr>
    </tbody>
  </table>
  <p><strong>来源明细（${summary.records.length} 条记录）</strong></p>
  <table border="1" style="width:100%;">
    <thead>
      <tr>
        <th style="text-align:left;">来源 IP</th>
        <th style="text-align:left;">Header From</th>
        <th style="text-align:right;">数量</th>
        <th style="text-align:left;">DKIM</th>
        <th style="text-align:left;">SPF</th>
        <th style="text-align:left;">处置</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>
  ${hiddenCount > 0 ? `<p style="margin-top:8px;">另有 ${hiddenCount} 条记录未展开，请下载原始附件查看完整 XML。</p>` : ''}
</div>`;

  const plainLines = [
    `DMARC 聚合报告摘要（附件：${attachmentFilename}）`,
    `报告域名：${summary.domain}`,
    `报告提交方：${summary.orgName}`,
    `报告编号：${summary.reportId}`,
    `统计周期：${summary.dateBegin} ~ ${summary.dateEnd}`,
    `发布策略：p=${summary.policy}; sp=${summary.subdomainPolicy}; adkim=${summary.adkim}; aspf=${summary.aspf}; pct=${summary.pct}`,
    `验签汇总：共 ${summary.totalMessages} 封，通过 ${summary.passMessages} 封（${passRate}）`,
    '',
    '来源明细：',
    ...displayedRecords.map(
      (r) =>
        `- ${r.sourceIp} | from=${r.headerFrom} | count=${r.count} | dkim=${r.dkim} | spf=${r.spf} | disposition=${r.disposition}`,
    ),
  ];

  return { html, plainText: plainLines.join('\n') };
}

function isPotentialDmarcAttachment(att: JmapBodyPart): boolean {
  const mime = normalizeMimeType(att.type);
  const name = (att.name ?? '').toLowerCase();
  const size = Number(att.size ?? 0);
  if (size > MAX_DMARC_COMPRESSED_BYTES) return false;
  if (mime === 'application/zip' || mime === 'application/x-zip-compressed' || name.endsWith('.zip')) {
    return true;
  }
  if (mime === 'application/gzip' || mime === 'application/x-gzip' || name.endsWith('.gz')) {
    return true;
  }
  if (mime === 'text/xml' || mime === 'application/xml' || name.endsWith('.xml')) {
    return true;
  }
  return false;
}

async function resolveInlineCidImages(
  rawHtml: string,
  allParts: JmapBodyPart[],
  downloadBlobBytes: (blobId: string, filename: string, mimeType: string) => Promise<Uint8Array | null>,
): Promise<string> {
  if (!/cid:/i.test(rawHtml)) return rawHtml;

  const cidMap = new Map<string, JmapBodyPart>();
  for (const part of allParts) {
    const cid = normalizeCid(part.cid);
    const mime = normalizeMimeType(part.type);
    if (!cid || !part.blobId) continue;
    if (!SAFE_INLINE_IMAGE_MIMES.has(mime)) continue;
    if (Number(part.size ?? 0) > MAX_INLINE_CID_BYTES) continue;
    if (!cidMap.has(cid)) {
      cidMap.set(cid, part);
    }
  }
  if (cidMap.size === 0) return rawHtml;

  const referencedCids = new Set<string>();
  const cidRegex = /cid:([^"'\s)>]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = cidRegex.exec(rawHtml)) !== null) {
    const normalized = normalizeCid(decodeURIComponentSafe(match[1] ?? ''));
    if (normalized && cidMap.has(normalized)) {
      referencedCids.add(normalized);
      if (referencedCids.size >= MAX_INLINE_CID_IMAGES) break;
    }
  }
  if (referencedCids.size === 0) return rawHtml;

  const dataUrlByCid = new Map<string, string>();
  await Promise.all(
    Array.from(referencedCids).map(async (cid) => {
      const part = cidMap.get(cid)!;
      const mime = normalizeMimeType(part.type);
      const bytes = await downloadBlobBytes(
        String(part.blobId),
        part.name ?? 'inline.bin',
        mime || 'application/octet-stream',
      );
      if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_CID_BYTES) return;
      const canonicalMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
      dataUrlByCid.set(cid, `data:${canonicalMime};base64,${Buffer.from(bytes).toString('base64')}`);
    }),
  );

  if (dataUrlByCid.size === 0) return rawHtml;
  return rawHtml.replace(/cid:([^"'\s)>]+)/gi, (full, rawCid: string) => {
    const normalized = normalizeCid(decodeURIComponentSafe(rawCid));
    return dataUrlByCid.get(normalized) ?? full;
  });
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Resolves HTML and plain-text bodies from a JMAP Email object according to RFC 8621,
 * handling multi-part bodies, text/plain parts inside htmlBody, text/html parts inside textBody,
 * inline cid: image embedding, nested bodyStructure text fallbacks, and RFC 7489 DMARC
 * attachment-only aggregate reports.
 */
export async function resolveJmapEmailBody(
  email: JmapBodySourceEmail,
  options: {
    allowRemoteImages: boolean;
    downloadBlobBytes?: (blobId: string, filename: string, mimeType: string) => Promise<Uint8Array | null>;
  },
): Promise<ResolvedEmailBody> {
  const bodyValues = email.bodyValues ?? {};
  const htmlParts = email.htmlBody ?? [];
  const textParts = email.textBody ?? [];

  // 1. Assemble HTML chunks from ALL htmlBody parts, respecting each part's actual MIME type
  //    (Per RFC 8621 §4.1.4, Stalwart places text/plain parts in htmlBody when no text/html exists.)
  const htmlChunks: string[] = [];
  for (const part of htmlParts) {
    if (!part.partId) continue;
    const val = bodyValues[part.partId]?.value ?? '';
    if (!val.trim()) continue;
    const mime = normalizeMimeType(part.type);
    if (mime === 'text/plain' || mime.startsWith('text/plain')) {
      htmlChunks.push(plainTextToSafeHtml(val));
    } else {
      htmlChunks.push(val);
    }
  }
  let rawHtml = htmlChunks.join('\n');

  // 2. Assemble plain text from ALL textBody parts; convert HTML-only parts cleanly instead of
  //    leaking raw HTML markup into plainText.
  const plainChunks: string[] = [];
  for (const part of textParts) {
    if (!part.partId) continue;
    const val = bodyValues[part.partId]?.value ?? '';
    if (!val.trim()) continue;
    const mime = normalizeMimeType(part.type);
    if (mime === 'text/html') {
      const converted = htmlToPlainText(val);
      if (converted) plainChunks.push(converted);
    } else {
      plainChunks.push(val);
    }
  }
  let plainText = plainChunks.join('\n\n').trim();
  if (!plainText && email.preview?.trim()) {
    plainText = email.preview.trim();
  }

  // Collect all parts from bodyStructure + attachments for cid: and fallback lookups
  const structureParts = collectBodyStructureParts(email.bodyStructure);
  const allParts: JmapBodyPart[] = [...structureParts, ...(email.attachments ?? [])];

  // 3. Resolve inline cid: images to safe base64 data URLs so they display inside sandboxed iframe
  if (rawHtml.trim() && options.downloadBlobBytes) {
    rawHtml = await resolveInlineCidImages(rawHtml, allParts, options.downloadBlobBytes);
  }

  // 4. Fallback: when htmlBody & textBody are both empty, inspect bodyStructure for readable text parts
  if (!rawHtml.trim() && !plainText && structureParts.length > 0 && options.downloadBlobBytes) {
    const candidate = structureParts.find((part) => {
      const mime = normalizeMimeType(part.type);
      const disp = (part.disposition ?? '').toLowerCase();
      const size = Number(part.size ?? 0);
      if (!part.blobId || size <= 0 || size > MAX_FALLBACK_TEXT_PART_BYTES) return false;
      if (disp === 'attachment') return false;
      return READABLE_FALLBACK_TEXT_TYPES.has(mime);
    });

    if (candidate?.blobId) {
      const mime = normalizeMimeType(candidate.type);
      const bytes = await options.downloadBlobBytes(
        String(candidate.blobId),
        candidate.name ?? 'body.txt',
        mime || 'text/plain',
      );
      if (bytes && bytes.byteLength > 0 && bytes.byteLength <= MAX_FALLBACK_TEXT_PART_BYTES) {
        const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        if (decoded.trim()) {
          if (mime === 'text/html') {
            rawHtml = decoded;
            plainText = htmlToPlainText(decoded);
          } else {
            plainText = decoded.trim();
          }
        }
      }
    }
  }

  // 5. Fallback for RFC 7489 attachment-only DMARC aggregate reports (e.g. single-part application/zip)
  if (!rawHtml.trim() && !plainText && options.downloadBlobBytes) {
    const attachments = email.attachments ?? [];
    const dmarcCandidate = attachments.find((att) => Boolean(att.blobId) && isPotentialDmarcAttachment(att));
    if (dmarcCandidate?.blobId) {
      const mime = normalizeMimeType(dmarcCandidate.type);
      const name = dmarcCandidate.name ?? 'dmarc-report';
      const rawBytes = await options.downloadBlobBytes(
        String(dmarcCandidate.blobId),
        name,
        mime || 'application/octet-stream',
      );
      if (rawBytes && rawBytes.byteLength > 0) {
        let xmlBytes: Uint8Array | null = null;
        if (
          mime === 'application/zip' ||
          mime === 'application/x-zip-compressed' ||
          name.toLowerCase().endsWith('.zip')
        ) {
          const entry = extractFirstZipEntrySafe(rawBytes, MAX_DMARC_UNCOMPRESSED_BYTES);
          if (entry && entry.filename.toLowerCase().endsWith('.xml')) {
            xmlBytes = entry.data;
          }
        } else if (
          mime === 'application/gzip' ||
          mime === 'application/x-gzip' ||
          name.toLowerCase().endsWith('.gz')
        ) {
          xmlBytes = extractGzipSafe(rawBytes, MAX_DMARC_UNCOMPRESSED_BYTES);
        } else if (
          mime === 'text/xml' ||
          mime === 'application/xml' ||
          name.toLowerCase().endsWith('.xml')
        ) {
          xmlBytes = rawBytes.byteLength <= MAX_DMARC_UNCOMPRESSED_BYTES ? rawBytes : null;
        }

        if (xmlBytes) {
          const xmlText = new TextDecoder('utf-8', { fatal: false }).decode(xmlBytes);
          const summary = parseDmarcAggregateReportXml(xmlText);
          if (summary) {
            const rendered = renderDmarcReportSummary(summary, name);
            rawHtml = rendered.html;
            plainText = rendered.plainText;
          }
        }
      }
    }
  }

  // 6. Sanitize HTML and fall back to plainText if HTML sanitizes to empty/invisible output
  if (rawHtml.trim()) {
    const sanitized = sanitizeEmailHtmlServer(rawHtml, {
      allowRemoteImages: options.allowRemoteImages,
    });
    if (hasRenderableEmailBody(sanitized.html)) {
      return {
        sanitizedHtml: sanitized.html,
        plainText: plainText || htmlToPlainText(rawHtml),
        blockedRemoteImageCount: sanitized.blockedRemoteImageCount,
        totalRemoteImageCount: sanitized.totalRemoteImageCount,
      };
    }
  }

  if (plainText.trim()) {
    return {
      sanitizedHtml: plainTextToSafeHtml(plainText),
      plainText,
      blockedRemoteImageCount: 0,
      totalRemoteImageCount: 0,
    };
  }

  return {
    sanitizedHtml: '',
    plainText: '',
    blockedRemoteImageCount: 0,
    totalRemoteImageCount: 0,
  };
}
