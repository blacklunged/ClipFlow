import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OAuthError } from '../../modules/publications/oauth.js';
import { AesGcmOAuthCredentialCipher } from './oauth-credential-codec.js';

const keyV1 = Buffer.alloc(32, 0x11);
const keyV2 = Buffer.alloc(32, 0x22);

function cipher(keys: Record<string, Buffer>, currentKeyId: string) {
  return new AesGcmOAuthCredentialCipher({ keys, currentKeyId });
}

test('codec round-trips a credential payload', () => {
  const codec = cipher({ v1: keyV1 }, 'v1');
  const plaintext = JSON.stringify({
    accessToken: 'ya29.secret',
    refreshToken: '1//refresh-secret',
  });
  const encrypted = codec.encrypt({
    purpose: 'credential',
    recordId: 'account-a',
    plaintext,
  });
  assert.equal(encrypted.keyId, 'v1');
  assert.equal(encrypted.nonce.byteLength, 12);
  const decrypted = codec.decrypt({
    purpose: 'credential',
    recordId: 'account-a',
    keyId: encrypted.keyId,
    nonce: encrypted.nonce,
    ciphertext: encrypted.ciphertext,
  });
  assert.equal(decrypted, plaintext);
});

test('codec ciphertext never contains the plaintext token', () => {
  const codec = cipher({ v1: keyV1 }, 'v1');
  const encrypted = codec.encrypt({
    purpose: 'credential',
    recordId: 'account-a',
    plaintext: 'ya29.this-token-must-not-appear',
  });
  const asText = Buffer.from(encrypted.ciphertext).toString('utf8');
  assert.equal(asText.includes('this-token-must-not-appear'), false);
});

test('codec rejects a payload decrypted with the wrong record id', () => {
  const codec = cipher({ v1: keyV1 }, 'v1');
  const encrypted = codec.encrypt({
    purpose: 'credential',
    recordId: 'account-a',
    plaintext: 'secret',
  });
  assert.throws(
    () =>
      codec.decrypt({
        purpose: 'credential',
        recordId: 'account-b',
        keyId: encrypted.keyId,
        nonce: encrypted.nonce,
        ciphertext: encrypted.ciphertext,
      }),
    (error: unknown) =>
      error instanceof OAuthError && error.code === 'OAUTH_CREDENTIAL_INVALID',
  );
});

test('codec detects tampered ciphertext', () => {
  const codec = cipher({ v1: keyV1 }, 'v1');
  const encrypted = codec.encrypt({
    purpose: 'credential',
    recordId: 'account-a',
    plaintext: 'secret',
  });
  const tampered = new Uint8Array(encrypted.ciphertext);
  tampered[0] = tampered[0] ^ 0xff;
  assert.throws(
    () =>
      codec.decrypt({
        purpose: 'credential',
        recordId: 'account-a',
        keyId: encrypted.keyId,
        nonce: encrypted.nonce,
        ciphertext: tampered,
      }),
    (error: unknown) =>
      error instanceof OAuthError && error.code === 'OAUTH_CREDENTIAL_INVALID',
  );
});

test('codec decrypts an old key while encrypting with the current key', () => {
  const old = cipher({ v1: keyV1 }, 'v1');
  const encrypted = old.encrypt({
    purpose: 'credential',
    recordId: 'account-a',
    plaintext: 'rotated-secret',
  });
  const rotated = cipher({ v1: keyV1, v2: keyV2 }, 'v2');
  const recovered = rotated.decrypt({
    purpose: 'credential',
    recordId: 'account-a',
    keyId: encrypted.keyId,
    nonce: encrypted.nonce,
    ciphertext: encrypted.ciphertext,
  });
  assert.equal(recovered, 'rotated-secret');
  const reencrypted = rotated.encrypt({
    purpose: 'credential',
    recordId: 'account-a',
    plaintext: recovered,
  });
  assert.equal(reencrypted.keyId, 'v2');
});

test('codec rejects an unknown key id', () => {
  const codec = cipher({ v1: keyV1 }, 'v1');
  const encrypted = codec.encrypt({
    purpose: 'credential',
    recordId: 'account-a',
    plaintext: 'secret',
  });
  assert.throws(
    () =>
      codec.decrypt({
        purpose: 'credential',
        recordId: 'account-a',
        keyId: 'v9',
        nonce: encrypted.nonce,
        ciphertext: encrypted.ciphertext,
      }),
    (error: unknown) =>
      error instanceof OAuthError && error.code === 'OAUTH_CREDENTIAL_INVALID',
  );
});
