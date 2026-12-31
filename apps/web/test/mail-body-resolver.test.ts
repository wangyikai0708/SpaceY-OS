import { deflateRawSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  StalwartJmapClient,
  extractFirstZipEntrySafe,
  parseDmarcAggregateReportXml,
  resolveJmapEmailBody,
  type AuthorizedMailboxContext,
} from '@/lib/server/jmap';

/**
 * Builds a minimal valid single-entry DEFLATE ZIP archive (Local File Header +
 * Central Directory + End of Central Directory) for anonymized DMARC regression tests.
 */
function buildSingleEntryZip(filename: string, content: Buffer): Uint8Array {
  const nameBuf = Buffer.from(filename, 'utf8');
  const compressed = deflateRawSync(content);

  // Local File Header (30 bytes + name)
  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4); // version needed
  lfh.writeUInt16LE(0, 6); // flags
  lfh.writeUInt16LE(8, 8); // deflate
  lfh.writeUInt32LE(0, 14); // crc32 (unused by reader)
  lfh.writeUInt32LE(compressed.length, 18);
  lfh.writeUInt32LE(content.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);
  nameBuf.copy(lfh, 30);

  const cdOffset = lfh.length + compressed.length;

  // Central Directory Header (46 bytes + name)
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0, 8);
  cd.writeUInt16LE(8, 10); // deflate
  cd.writeUInt32LE(0, 16);
  cd.writeUInt32LE(compressed.length, 20);
  cd.writeUInt32LE(content.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42); // local header offset
  nameBuf.copy(cd, 46);

  // End of Central Directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return new Uint8Array(Buffer.concat([lfh, compressed, cd, eocd]));
}

const SAMPLE_DMARC_XML = `<?xml version="1.0" encoding="UTF-8" ?>
<feedback>
  <report_metadata>
    <org_name>reporter.example</org_name>
    <email>dmarc-noreply@reporter.example</email>
    <report_id>1000200030004000</report_id>
    <date_range>
      <begin>1700000000</begin>
      <end>1700086400</end>
    </date_range>
  </report_metadata>
  <policy_published>
    <domain>target.example</domain>
    <adkim>r</adkim>
    <aspf>r</aspf>
    <p>quarantine</p>
    <sp>quarantine</sp>
    <pct>100</pct>
  </policy_published>
  <record>
    <row>
      <source_ip>198.51.100.10</source_ip>
      <count>3</count>
      <policy_evaluated>
        <disposition>none</disposition>
        <dkim>pass</dkim>
        <spf>pass</spf>
      </policy_evaluated>
    </row>
    <identifiers>
      <header_from>target.example</header_from>
    </identifiers>
  </record>
</feedback>`;

describe('JMAP Body Resolver & Attachment-Only / Multi-Part / CID Regression Suite', () => {
  it('parses single-part application/zip DMARC aggregate report (empty htmlBody/textBody) end-to-end via StalwartJmapClient', async () => {
    const zipBytes = buildSingleEntryZip(
      'reporter.example!target.example!1700000000!1700086400.xml',
      Buffer.from(SAMPLE_DMARC_XML, 'utf8'),
    );

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/.well-known/jmap')) {
        return new Response(
          JSON.stringify({
            username: 'admin',
            apiUrl: '/jmap/',
            uploadUrl: '/jmap/upload/{accountId}/',
            downloadUrl: '/jmap/download/{accountId}/{blobId}/{name}?type={type}',
            eventSourceUrl: '/jmap/eventsource',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'admin_acc' },
            capabilities: {},
          }),
          { status: 200 },
        );
      }

      if (url.includes('/jmap/download/acc_target/blob_dmarc_zip/')) {
        return new Response(Buffer.from(zipBytes), {
          status: 200,
          headers: {
            'Content-Type': 'application/zip',
            'Content-Length': String(zipBytes.byteLength),
          },
        });
      }

      const body = JSON.parse(String(init?.body ?? '{}')) as {
        methodCalls: Array<[string, Record<string, unknown>, string]>;
      };
      const firstMethod = body.methodCalls[0]?.[0];

      if (firstMethod === 'Principal/get') {
        return new Response(
          JSON.stringify({
            methodResponses: [
              ['Principal/get', { list: [{ id: 'acc_target', name: 'user@target.example' }] }, 'p0'],
            ],
          }),
          { status: 200 },
        );
      }

      if (firstMethod === 'Mailbox/get') {
        return new Response(
          JSON.stringify({
            methodResponses: [
              ['Mailbox/get', { list: [{ id: 'a', name: 'Inbox', role: 'inbox', totalEmails: 1, unreadEmails: 0 }] }, 'm0'],
            ],
          }),
          { status: 200 },
        );
      }

      if (firstMethod === 'Email/get') {
        return new Response(
          JSON.stringify({
            methodResponses: [
              [
                'Email/get',
                {
                  list: [
                    {
                      id: 'E_DMARC_1',
                      threadId: 'T_DMARC_1',
                      mailboxIds: { a: true },
                      keywords: { $seen: true },
                      from: [{ name: 'DMARC Reporter', email: 'dmarc-noreply@reporter.example' }],
                      to: [{ email: 'user@target.example' }],
                      subject: 'Report domain: target.example Submitter: reporter.example Report-ID: 1000200030004000',
                      preview: '',
                      receivedAt: '2026-12-31T10:16:10Z',
                      hasAttachment: true,
                      htmlBody: [],
                      textBody: [],
                      bodyValues: {},
                      bodyStructure: {
                        partId: '0',
                        blobId: 'blob_dmarc_zip',
                        size: zipBytes.byteLength,
                        name: 'reporter.example!target.example!1700000000!1700086400.zip',
                        type: 'application/zip',
                        disposition: 'attachment',
                      },
                      attachments: [
                        {
                          partId: '0',
                          blobId: 'blob_dmarc_zip',
                          size: zipBytes.byteLength,
                          name: 'reporter.example!target.example!1700000000!1700086400.zip',
                          type: 'application/zip',
                          disposition: 'attachment',
                        },
                      ],
                    },
                  ],
                },
                'e0',
              ],
            ],
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ methodResponses: [] }), { status: 200 });
    };

    const client = new StalwartJmapClient({
      baseUrl: 'http://stalwart:8080',
      authMode: 'admin_basic',
      masterUser: 'admin',
      masterPassword: 'pw',
      adminUser: 'admin',
      adminPassword: 'pw',
      fetchFn: mockFetch,
    });

    const ctx: AuthorizedMailboxContext = {
      mailboxId: 'mbx-target',
      address: 'user@target.example',
      localPart: 'user',
      displayName: 'Target User',
      aliases: [],
      status: 'active',
      canSend: true,
      domainId: 'dom-target',
      domainName: 'target.example',
      domainBrandName: 'Target',
      domainBadgeColor: 'violet',
      sendingEnabled: true,
      dnsHealth: 'yellow',
      defaultSignatureHtml: '',
      stalwartPrincipalName: 'user@target.example',
    };

    const detail = await client.getMessageDetail(ctx, 'E_DMARC_1', {
      allowRemoteImages: false,
      senderTrustedForImages: false,
    });

    expect(detail.sanitizedHtml).toContain('DMARC 聚合报告摘要');
    expect(detail.sanitizedHtml).toContain('target.example');
    expect(detail.sanitizedHtml).toContain('198.51.100.10');
    expect(detail.sanitizedHtml).toContain('100%');
    expect(detail.plainText).toContain('1000200030004000');
    expect(detail.attachments).toHaveLength(1);
    expect(detail.attachments[0]?.filename).toBe('reporter.example!target.example!1700000000!1700086400.zip');
  });

  it('supports gzipped DMARC XML reports, neutralizes hostile XML payloads, and enforces zip-bomb bounds', async () => {
    const hostileXml = SAMPLE_DMARC_XML.replace(
      'reporter.example',
      '<script>alert(1)</script>evil.example',
    );
    const gzBytes = new Uint8Array(gzipSync(Buffer.from(hostileXml, 'utf8')));

    const res = await resolveJmapEmailBody(
      {
        htmlBody: [],
        textBody: [],
        bodyValues: {},
        attachments: [
          {
            blobId: 'blob_gz',
            name: 'evil.example!target.example!1700000000!1700086400.xml.gz',
            type: 'application/gzip',
            size: gzBytes.byteLength,
            disposition: 'attachment',
          },
        ],
      },
      {
        allowRemoteImages: false,
        downloadBlobBytes: async () => gzBytes,
      },
    );

    expect(res.sanitizedHtml).toContain('DMARC 聚合报告摘要');
    expect(res.sanitizedHtml).not.toMatch(/<script/i);
    expect(res.sanitizedHtml).toContain('evil.example');

    // Oversized uncompressed ZIP is rejected safely
    const hugeContent = Buffer.alloc(600 * 1024, 'A');
    const hugeZip = buildSingleEntryZip('huge.xml', hugeContent);
    expect(extractFirstZipEntrySafe(hugeZip, 512 * 1024)).toBeNull();
    expect(parseDmarcAggregateReportXml('<not-a-dmarc-doc/>')).toBeNull();
  });

  it('returns empty sanitizedHtml for generic attachment-only PDF emails instead of fake empty <pre> tags', async () => {
    const res = await resolveJmapEmailBody(
      {
        htmlBody: [],
        textBody: [],
        bodyValues: {},
        preview: '',
        attachments: [
          {
            blobId: 'blob_pdf',
            name: 'invoice-2026.pdf',
            type: 'application/pdf',
            size: 12000,
            disposition: 'attachment',
          },
        ],
      },
      {
        allowRemoteImages: false,
        downloadBlobBytes: async () => new TextEncoder().encode('%PDF-1.7'),
      },
    );

    expect(res.sanitizedHtml).toBe('');
    expect(res.plainText).toBe('');
  });

  it('concatenates multi-part htmlBody, preserves text/plain inside htmlBody, and converts HTML-only textBody to clean plainText', async () => {
    // Case A: Multi-part htmlBody + text/plain part placed inside htmlBody (RFC 8621 §4.1.4)
    const plainInHtml = await resolveJmapEmailBody(
      {
        htmlBody: [
          { partId: '1', type: 'text/plain' },
          { partId: '2', type: 'text/plain' },
        ],
        textBody: [
          { partId: '1', type: 'text/plain' },
          { partId: '2', type: 'text/plain' },
        ],
        bodyValues: {
          '1': { value: 'Hello <alice@example.com>,\nLine 2' },
          '2': { value: 'Footer section' },
        },
      },
      { allowRemoteImages: false },
    );

    expect(plainInHtml.sanitizedHtml).toContain('&lt;alice@example.com&gt;');
    expect(plainInHtml.sanitizedHtml).toContain('Line 2');
    expect(plainInHtml.sanitizedHtml).toContain('Footer section');

    // Case B: HTML-only email where Stalwart maps textBody to text/html
    const htmlOnly = await resolveJmapEmailBody(
      {
        htmlBody: [{ partId: '0', type: 'text/html' }],
        textBody: [{ partId: '0', type: 'text/html' }],
        bodyValues: {
          '0': { value: '<html><head><style>.x{color:red}</style></head><body><p>Order <b>#1024</b> confirmed.</p></body></html>' },
        },
      },
      { allowRemoteImages: false },
    );

    expect(htmlOnly.sanitizedHtml).toContain('Order');
    expect(htmlOnly.plainText).toBe('Order #1024 confirmed.');
    expect(htmlOnly.plainText).not.toContain('<html');
  });

  it('falls back to plainText when HTML body becomes empty after DOMPurify sanitization', async () => {
    const res = await resolveJmapEmailBody(
      {
        htmlBody: [{ partId: '2', type: 'text/html' }],
        textBody: [{ partId: '1', type: 'text/plain' }],
        bodyValues: {
          '1': { value: 'Readable plain text fallback body' },
          '2': { value: '<style>body{display:none}</style><script>alert(1)</script><!-- empty -->' },
        },
      },
      { allowRemoteImages: false },
    );

    expect(res.sanitizedHtml).toContain('Readable plain text fallback body');
    expect(res.plainText).toBe('Readable plain text fallback body');
  });

  it('resolves nested bodyStructure text fallback and embeds safe raster inline cid: images while ignoring SVG cid:', async () => {
    // Nested readable delivery-status part when htmlBody/textBody are empty
    const dsnBytes = new TextEncoder().encode('Reporting-MTA: dns; mx.example\nAction: delivered');
    const dsnRes = await resolveJmapEmailBody(
      {
        htmlBody: [],
        textBody: [],
        bodyValues: {},
        bodyStructure: {
          type: 'multipart/report',
          subParts: [
            {
              partId: '2',
              blobId: 'blob_dsn',
              type: 'message/delivery-status',
              size: dsnBytes.byteLength,
            },
          ],
        },
      },
      {
        allowRemoteImages: false,
        downloadBlobBytes: async (blobId) => (blobId === 'blob_dsn' ? dsnBytes : null),
      },
    );
    expect(dsnRes.sanitizedHtml).toContain('Reporting-MTA');

    // Inline cid: raster PNG is embedded as data URL; SVG cid: is NOT embedded
    const tinyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const cidRes = await resolveJmapEmailBody(
      {
        htmlBody: [{ partId: '1', type: 'text/html' }],
        textBody: [],
        bodyValues: {
          '1': { value: '<p>Logo: <img src="cid:logo@example" alt="Logo" /><img src="cid:bad@example" alt="SVG" /></p>' },
        },
        bodyStructure: {
          type: 'multipart/related',
          subParts: [
            { partId: '1', type: 'text/html' },
            { partId: '2', blobId: 'blob_png', type: 'image/png', size: tinyPng.byteLength, cid: '<logo@example>' },
            { partId: '3', blobId: 'blob_svg', type: 'image/svg+xml', size: 24, cid: '<bad@example>' },
          ],
        },
      },
      {
        allowRemoteImages: false,
        downloadBlobBytes: async (blobId) => (blobId === 'blob_png' ? tinyPng : null),
      },
    );

    expect(cidRes.sanitizedHtml).toContain('src="data:image/png;base64,iVBORw=="');
    expect(cidRes.sanitizedHtml).not.toContain('data:image/svg+xml');
  });
});
