import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deliverViaSmtp, SmtpDeliveryError } from '../src/smtp-client.js';
import { MockSmtpServer } from './mock-smtp.js';

function writeTempEml(content: string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spacey-smtp-test-'));
  const file = path.join(dir, 'msg.eml');
  fs.writeFileSync(file, content, 'utf8');
  return { dir, file };
}

test('deliverViaSmtp streams RFC 5321 DATA with dot-stuffing, bare LF normalization, and null bounce sender', async () => {
  const smtp = new MockSmtpServer();
  const port = await smtp.start();
  const { dir, file } = writeTempEml(
    'From: mailer-daemon@example.com\nTo: hi@skotor.com\nSubject: Dot Test\n\nLine 1\n.Leading dot\n..Double dot\n.',
  );

  try {
    const res = await deliverViaSmtp({
      host: '127.0.0.1',
      port,
      heloDomain: 'ingest.skotor.com',
      startTls: 'auto',
      tlsRejectUnauthorized: true,
      connectTimeoutMs: 3000,
      commandTimeoutMs: 5000,
      envelopeFrom: '',
      envelopeTo: 'hi@skotor.com',
      blobPath: file,
    });

    assert.equal(res.code, 250);
    assert.equal(smtp.received.length, 1);
    const msg = smtp.received[0]!;
    assert.equal(msg.helo, 'ingest.skotor.com');
    assert.equal(msg.mailFrom, '');
    assert.deepEqual(msg.rcptTo, ['hi@skotor.com']);
    assert.equal(
      msg.data,
      'From: mailer-daemon@example.com\r\nTo: hi@skotor.com\r\nSubject: Dot Test\r\n\r\nLine 1\r\n.Leading dot\r\n..Double dot\r\n.',
    );
  } finally {
    await smtp.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deliverViaSmtp distinguishes transient 4xx vs permanent 5xx errors', async () => {
  const smtp = new MockSmtpServer();
  const port = await smtp.start();
  const { dir, file } = writeTempEml('Subject: err\r\n\r\nbody\r\n');

  try {
    smtp.mode = { type: 'temp_fail_rcpt', code: 451, message: 'Try again later' };
    await assert.rejects(
      () =>
        deliverViaSmtp({
          host: '127.0.0.1',
          port,
          heloDomain: 'ingest.skotor.com',
          startTls: 'off',
          tlsRejectUnauthorized: true,
          connectTimeoutMs: 3000,
          commandTimeoutMs: 5000,
          envelopeFrom: 'a@b.com',
          envelopeTo: 'hi@skotor.com',
          blobPath: file,
        }),
      (err: unknown) => {
        assert.ok(err instanceof SmtpDeliveryError);
        assert.equal(err.permanent, false);
        assert.equal(err.smtpCode, 451);
        return true;
      },
    );

    smtp.mode = { type: 'perm_fail_rcpt', code: 550, message: '5.1.1 User unknown' };
    await assert.rejects(
      () =>
        deliverViaSmtp({
          host: '127.0.0.1',
          port,
          heloDomain: 'ingest.skotor.com',
          startTls: 'off',
          tlsRejectUnauthorized: true,
          connectTimeoutMs: 3000,
          commandTimeoutMs: 5000,
          envelopeFrom: 'a@b.com',
          envelopeTo: 'hi@skotor.com',
          blobPath: file,
        }),
      (err: unknown) => {
        assert.ok(err instanceof SmtpDeliveryError);
        assert.equal(err.permanent, true);
        assert.equal(err.smtpCode, 550);
        return true;
      },
    );
  } finally {
    await smtp.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
