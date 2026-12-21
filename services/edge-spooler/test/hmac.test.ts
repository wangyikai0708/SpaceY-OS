import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import {
  computeHmacSignature,
  HEADERS,
  normalizeEnvelopeAddress,
  PROTOCOL_VERSION,
  sha256Hex,
  stripSubaddress,
  UNSIGNED_PAYLOAD_SENTINEL,
  verifySignedRequestHeaders,
} from '../src/hmac.js';

const TEST_SECRET = 'a'.repeat(64);
const OLD_SECRET = 'b'.repeat(64);

function makeSignedHeaders(overrides: Partial<Record<string, string>> = {}, secret = TEST_SECRET, nowSec = 1_766_368_800) {
  const fields = {
    method: 'POST',
    pathname: '/ingest',
    timestamp: overrides[HEADERS.timestamp] ?? String(nowSec),
    nonce: overrides[HEADERS.nonce] ?? '0123456789abcdef0123456789abcdef',
    envelopeFrom: overrides[HEADERS.envelopeFrom] ?? 'sender@external.org',
    envelopeTo: overrides[HEADERS.envelopeTo] ?? 'hi@skotor.com',
    rawSize: overrides[HEADERS.rawSize] ?? '128',
    bodySha256: overrides[HEADERS.bodySha256] ?? UNSIGNED_PAYLOAD_SENTINEL,
  };
  const sig = overrides[HEADERS.signature] ?? computeHmacSignature(secret, fields);
  return {
    [HEADERS.version]: overrides[HEADERS.version] ?? PROTOCOL_VERSION,
    [HEADERS.timestamp]: fields.timestamp,
    [HEADERS.nonce]: fields.nonce,
    [HEADERS.envelopeFrom]: fields.envelopeFrom,
    [HEADERS.envelopeTo]: fields.envelopeTo,
    [HEADERS.rawSize]: fields.rawSize,
    [HEADERS.bodySha256]: fields.bodySha256,
    [HEADERS.signature]: sig,
  };
}

test('normalizeEnvelopeAddress and stripSubaddress handle edge cases', () => {
  assert.equal(normalizeEnvelopeAddress('  <Hi+GitHub@Skotor.COM>  ', false), 'hi+github@skotor.com');
  assert.equal(normalizeEnvelopeAddress('<>', true), '');
  assert.equal(normalizeEnvelopeAddress('', true), '');
  assert.equal(normalizeEnvelopeAddress('', false), null);
  assert.equal(normalizeEnvelopeAddress('bad\r\nheader@skotor.com', false), null);
  assert.equal(stripSubaddress('hi+github@skotor.com'), 'hi@skotor.com');
  assert.equal(stripSubaddress('hi@skotor.com'), null);
  assert.equal(stripSubaddress('+leading@skotor.com'), null);
});

test('verifySignedRequestHeaders accepts valid signature and rotated previous secret', () => {
  const nowSec = 1_766_368_800;
  const headers = makeSignedHeaders({}, TEST_SECRET, nowSec);
  const res = verifySignedRequestHeaders({
    method: 'POST',
    pathname: '/ingest',
    headers,
    secrets: [TEST_SECRET],
    maxSkewSeconds: 300,
    allowUnsignedPayload: true,
    nowSeconds: nowSec,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.fields.envelopeTo, 'hi@skotor.com');
    assert.equal(res.isUnsignedPayload, true);
  }

  // Zero-downtime rotation: signed with previous secret
  const prevHeaders = makeSignedHeaders({}, OLD_SECRET, nowSec);
  const prevRes = verifySignedRequestHeaders({
    method: 'POST',
    pathname: '/ingest',
    headers: prevHeaders,
    secrets: [TEST_SECRET, OLD_SECRET],
    maxSkewSeconds: 300,
    allowUnsignedPayload: true,
    nowSeconds: nowSec,
  });
  assert.equal(prevRes.ok, true);
});

test('verifySignedRequestHeaders rejects tampered signature, wrong secret, and expired timestamps', () => {
  const nowSec = 1_766_368_800;

  // Tampered envelopeTo after signing
  const tampered = makeSignedHeaders({}, TEST_SECRET, nowSec);
  tampered[HEADERS.envelopeTo] = 'admin@skotor.com';
  const tamperedRes = verifySignedRequestHeaders({
    method: 'POST',
    pathname: '/ingest',
    headers: tampered,
    secrets: [TEST_SECRET],
    maxSkewSeconds: 300,
    allowUnsignedPayload: true,
    nowSeconds: nowSec,
  });
  assert.equal(tamperedRes.ok, false);
  if (!tamperedRes.ok) assert.equal(tamperedRes.code, 'INVALID_SIGNATURE');

  // Timestamp outside ±300s replay window (past)
  const expired = makeSignedHeaders({ [HEADERS.timestamp]: String(nowSec - 301) }, TEST_SECRET, nowSec);
  const expiredRes = verifySignedRequestHeaders({
    method: 'POST',
    pathname: '/ingest',
    headers: expired,
    secrets: [TEST_SECRET],
    maxSkewSeconds: 300,
    allowUnsignedPayload: true,
    nowSeconds: nowSec,
  });
  assert.equal(expiredRes.ok, false);
  if (!expiredRes.ok) assert.equal(expiredRes.code, 'TIMESTAMP_OUT_OF_WINDOW');

  // UNSIGNED-PAYLOAD disallowed when endpoint requires body digest
  const unsignedOnStrict = makeSignedHeaders({}, TEST_SECRET, nowSec);
  const strictRes = verifySignedRequestHeaders({
    method: 'POST',
    pathname: '/ingest',
    headers: unsignedOnStrict,
    secrets: [TEST_SECRET],
    maxSkewSeconds: 300,
    allowUnsignedPayload: false,
    nowSeconds: nowSec,
  });
  assert.equal(strictRes.ok, false);
  if (!strictRes.ok) assert.equal(strictRes.code, 'UNSIGNED_PAYLOAD_NOT_ALLOWED');

  // Valid body sha256 passes strict check
  const bodyHash = sha256Hex('{"to":"hi@skotor.com"}');
  const strictHeaders = makeSignedHeaders({ [HEADERS.bodySha256]: bodyHash }, TEST_SECRET, nowSec);
  const okStrict = verifySignedRequestHeaders({
    method: 'POST',
    pathname: '/ingest',
    headers: strictHeaders,
    secrets: [TEST_SECRET],
    maxSkewSeconds: 300,
    allowUnsignedPayload: false,
    nowSeconds: nowSec,
  });
  assert.equal(okStrict.ok, true);
});

test('loadConfig rejects placeholder secrets and weak secrets', () => {
  assert.throws(
    () =>
      loadConfig({
        EDGE_HMAC_SECRET: 'REPLACE_WITH_64_HEX_HMAC_SECRET',
        ADMIN_API_TOKEN: 'a'.repeat(32),
      }),
    /refusing placeholder/,
  );
  assert.throws(
    () =>
      loadConfig({
        EDGE_HMAC_SECRET: 'short',
        ADMIN_API_TOKEN: 'a'.repeat(32),
      }),
    /at least 16 characters/,
  );
  const cfg = loadConfig({
    EDGE_HMAC_SECRET: 'a'.repeat(64),
    ADMIN_API_TOKEN: 'b'.repeat(64),
  });
  assert.equal(cfg.smtpHost, '10.8.0.2');
  assert.equal(cfg.smtpPort, 2525);
  assert.deepEqual(cfg.retryBackoffSeconds, [30, 120, 600, 1800]);
  assert.equal(cfg.queueMaxAgeSeconds, 259_200);
  assert.equal(cfg.alertBacklogThresholdSeconds, 900);
});
