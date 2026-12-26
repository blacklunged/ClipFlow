import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SourceCredentialRecord } from '../../modules/sources/remote-source.js';
import { AesGcmSourceCredentialCodec } from './sql-source-repository.js';

const sourceId = 'source-test';
const urlFingerprint = 'a'.repeat(64);
const now = new Date('2026-12-25T12:00:00.000Z');

function encryptedRecord(
  codec: AesGcmSourceCredentialCodec,
): SourceCredentialRecord {
  const material = codec.encrypt({
    plaintext: 'https://fixture.example/file.mp4?token=secret',
    sourceId,
    sourceRevision: 1,
    urlFingerprint,
  });
  return {
    ...material,
    id: 'credential-test',
    sourceId,
    sourceRevision: 1,
    urlFingerprint,
    expiresAt: new Date(now.getTime() + 60_000),
    revokedAt: null,
  };
}

describe('source credential AEAD codec', () => {
  it('round-trips encrypted URLs and rejects tampering or scope changes', () => {
    const codec = new AesGcmSourceCredentialCodec({
      key: Buffer.alloc(32, 7),
      keyId: 'key-v1',
      now: () => now,
    });
    const record = encryptedRecord(codec);
    assert.equal(
      codec.decrypt(record, {
        sourceId,
        sourceRevision: 1,
        urlFingerprint,
      }),
      'https://fixture.example/file.mp4?token=secret',
    );
    const tampered = Buffer.from(record.ciphertext);
    tampered[0] ^= 1;
    assert.throws(
      () =>
        codec.decrypt(
          { ...record, ciphertext: tampered },
          { sourceId, sourceRevision: 1, urlFingerprint },
        ),
      { message: 'SOURCE_CREDENTIAL_INVALID' },
    );
    assert.throws(
      () =>
        codec.decrypt(record, {
          sourceId: 'different-source',
          sourceRevision: 1,
          urlFingerprint,
        }),
      { message: 'SOURCE_CREDENTIAL_INVALID' },
    );
    assert.throws(
      () =>
        codec.decrypt(record, {
          sourceId,
          sourceRevision: 2,
          urlFingerprint,
        }),
      { message: 'SOURCE_CREDENTIAL_INVALID' },
    );
  });

  it('rejects expired and revoked credentials', () => {
    const codec = new AesGcmSourceCredentialCodec({
      key: Buffer.alloc(32, 9),
      now: () => now,
    });
    const record = encryptedRecord(codec);
    assert.throws(
      () =>
        codec.decrypt(
          { ...record, expiresAt: now },
          { sourceId, sourceRevision: 1, urlFingerprint },
        ),
      { message: 'SOURCE_CREDENTIAL_INVALID' },
    );
    assert.throws(
      () =>
        codec.decrypt(
          { ...record, revokedAt: now },
          { sourceId, sourceRevision: 1, urlFingerprint },
        ),
      { message: 'SOURCE_CREDENTIAL_INVALID' },
    );
  });

  it('fails closed when no key is configured', () => {
    const codec = new AesGcmSourceCredentialCodec({});
    assert.throws(
      () =>
        codec.encrypt({
          plaintext: 'https://fixture.example/file',
          sourceId,
          sourceRevision: 1,
          urlFingerprint,
        }),
      { message: 'SOURCE_NOT_CONFIGURED' },
    );
  });
});
