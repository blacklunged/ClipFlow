import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { HttpsSourceUrlNormalizer } from './source-url.js';

const normalizer = new HttpsSourceUrlNormalizer();

describe('HTTPS source URL normalization', () => {
  it('drops the fragment while preserving the query for fingerprinting', () => {
    const value = 'https://EXAMPLE.com:443/a/file.mp4?token=secret#ignored';
    const normalized = normalizer.normalize(value);
    assert.equal(normalized.url, 'https://example.com/a/file.mp4?token=secret');
    assert.equal(normalized.host, 'example.com');
    assert.equal(normalized.port, 443);
    assert.equal(
      normalized.fingerprint,
      createHash('sha256').update(normalized.url).digest('hex'),
    );
    assert.equal(
      normalizer.normalize('https://example.com/a/file.mp4?token=other#ignored')
        .fingerprint === normalized.fingerprint,
      false,
    );
  });

  it('rejects non-HTTPS, userinfo, unsafe ports, controls and oversized URLs', () => {
    const invalid = [
      'http://example.com/file.mp4',
      'https://user:pass@example.com/file.mp4',
      'https://example.com:8443/file.mp4',
      'https://example.com/file.mp4\r\ntest',
      ' https://example.com/file.mp4',
      'https://[fe80::1%25eth0]/file.mp4',
      `https://example.com/${'a'.repeat(4096)}`,
    ];
    for (const value of invalid)
      assert.throws(
        () => normalizer.normalize(value),
        (error: unknown) =>
          error instanceof Error && error.message === 'SOURCE_INVALID_URL',
      );
  });
});
