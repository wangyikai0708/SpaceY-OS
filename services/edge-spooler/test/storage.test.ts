import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SpoolStorage } from '../src/storage.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'spacey-spooler-storage-'));
}

test('SQLite queue persists across restart and recovers interrupted delivering messages', () => {
  const dir = makeTempDir();
  try {
    const s1 = new SpoolStorage(dir);
    const id = s1.allocateMessageId();
    const blobPath = s1.getBlobFinalPath(id);
    fs.writeFileSync(blobPath, 'Subject: persist\r\n\r\nhello\r\n');
    // Also plant an orphan temp file
    const orphanTmp = s1.getBlobTempPath('orphan-1');
    fs.writeFileSync(orphanTmp, 'partial upload');

    s1.enqueueMessage({
      id,
      envelopeFrom: 'alice@example.com',
      envelopeTo: 'hi@skotor.com',
      sizeBytes: 27,
      sha256: 'a'.repeat(64),
      blobPath,
      maxAgeSeconds: 259_200,
      nowSec: 1000,
    });

    // Claim message so it is in 'delivering' state, then simulate crash/close
    const claimed = s1.claimDueMessages(5, 1000);
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0]!.status, 'delivering');

    // Record a nonce before restart
    assert.equal(s1.recordNonceIfFresh('nonce-persist-0001', 600, 1000), true);
    assert.equal(s1.recordNonceIfFresh('nonce-persist-0001', 600, 1005), false);
    s1.close();

    // Reopen storage: interrupted 'delivering' must be reset to 'pending', orphan .tmp removed, nonce still blocked
    const s2 = new SpoolStorage(dir);
    const recovered = s2.getMessage(id);
    assert.ok(recovered);
    assert.equal(recovered.status, 'pending');
    assert.equal(fs.existsSync(orphanTmp), false);
    assert.equal(fs.existsSync(blobPath), true);
    assert.equal(s2.recordNonceIfFresh('nonce-persist-0001', 600, 1010), false);
    // After TTL expiration, same nonce is purged
    assert.equal(s2.recordNonceIfFresh('nonce-persist-0001', 600, 1700), true);
    s2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('whitelist supports active, suspended_archive, suspended_reject, and subaddressing', () => {
  const dir = makeTempDir();
  try {
    const storage = new SpoolStorage(dir);
    storage.replaceWhitelist([
      { address: 'hi@skotor.com', status: 'active' },
      { address: 'archive@skotor.com', status: 'suspended_archive' },
      { address: 'closed@skotor.com', status: 'suspended_reject' },
    ]);

    assert.equal(storage.checkRecipient('HI@skotor.com', true).allowed, true);
    assert.equal(storage.checkRecipient('hi+newsletter@skotor.com', true).allowed, true);
    assert.equal(storage.checkRecipient('hi+newsletter@skotor.com', false).allowed, false);
    assert.equal(storage.checkRecipient('archive@skotor.com', true).allowed, true);
    assert.equal(storage.checkRecipient('closed@skotor.com', true).allowed, false);
    assert.equal(storage.checkRecipient('closed+tag@skotor.com', true).allowed, false);
    assert.equal(storage.checkRecipient('nobody@skotor.com', true).allowed, false);

    storage.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
