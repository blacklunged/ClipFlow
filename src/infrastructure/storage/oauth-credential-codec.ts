import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { OAuthError } from '../../modules/publications/oauth.js';
import type {
  OAuthCiphertext,
  OAuthCredentialCipher,
} from '../../modules/publications/oauth-repository.js';

const aadVersion = 1;
const validKeyId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function aad(input: {
  purpose: string;
  recordId: string;
  keyId: string;
}): Buffer {
  return Buffer.from(JSON.stringify({ version: aadVersion, ...input }));
}

function normalizeKeys(
  keys: ReadonlyMap<string, Buffer> | Record<string, Buffer>,
): Map<string, Buffer> {
  const entries =
    keys instanceof Map ? [...keys.entries()] : Object.entries(keys);
  if (entries.length === 0)
    throw new OAuthError('OAUTH_NOT_CONFIGURED', 'keys');
  const map = new Map<string, Buffer>();
  for (const [keyId, key] of entries) {
    if (!validKeyId.test(keyId))
      throw new OAuthError('OAUTH_NOT_CONFIGURED', `keyId:${keyId}`);
    if (key.byteLength !== 32)
      throw new OAuthError('OAUTH_NOT_CONFIGURED', `key:${keyId}`);
    map.set(keyId, key);
  }
  return map;
}

// AES-256-GCM with a keyring. New secrets always use the current key, while
// decryption resolves the key id stored on each row so keys can be rotated
// without losing access to existing credentials.
export class AesGcmOAuthCredentialCipher implements OAuthCredentialCipher {
  private readonly keys: Map<string, Buffer>;
  private readonly currentKeyId: string;

  constructor(options: {
    readonly keys: ReadonlyMap<string, Buffer> | Record<string, Buffer>;
    readonly currentKeyId: string;
  }) {
    this.keys = normalizeKeys(options.keys);
    if (!this.keys.has(options.currentKeyId))
      throw new OAuthError('OAUTH_NOT_CONFIGURED', 'currentKeyId');
    this.currentKeyId = options.currentKeyId;
  }

  get currentKey(): string {
    return this.currentKeyId;
  }

  encrypt(input: {
    readonly purpose: 'authorization_state' | 'credential';
    readonly recordId: string;
    readonly plaintext: string;
  }): OAuthCiphertext {
    this.requireInput(input.purpose, input.recordId);
    if (input.plaintext.length === 0)
      throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'plaintext');
    const key = this.keys.get(this.currentKeyId);
    if (!key) throw new OAuthError('OAUTH_NOT_CONFIGURED', 'currentKeyId');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, {
      authTagLength: 16,
    });
    cipher.setAAD(
      aad({
        purpose: input.purpose,
        recordId: input.recordId,
        keyId: this.currentKeyId,
      }),
    );
    const encrypted = Buffer.concat([
      cipher.update(input.plaintext, 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      keyId: this.currentKeyId,
      nonce: new Uint8Array(nonce),
      ciphertext: new Uint8Array(encrypted),
    };
  }

  decrypt(input: {
    readonly purpose: 'authorization_state' | 'credential';
    readonly recordId: string;
    readonly keyId: string;
    readonly nonce: Uint8Array;
    readonly ciphertext: Uint8Array;
  }): string {
    this.requireInput(input.purpose, input.recordId);
    const key = this.keys.get(input.keyId);
    if (!key) throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'keyId');
    if (input.nonce.byteLength !== 12 || input.ciphertext.byteLength < 17)
      throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'shape');
    const ciphertext = Buffer.from(input.ciphertext);
    const authTag = ciphertext.subarray(ciphertext.length - 16);
    const encrypted = ciphertext.subarray(0, ciphertext.length - 16);
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(input.nonce),
        {
          authTagLength: 16,
        },
      );
      decipher.setAAD(
        aad({
          purpose: input.purpose,
          recordId: input.recordId,
          keyId: input.keyId,
        }),
      );
      decipher.setAuthTag(authTag);
      return Buffer.concat([
        decipher.update(encrypted),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'auth');
    }
  }

  private requireInput(
    purpose: 'authorization_state' | 'credential',
    recordId: string,
  ): void {
    if (purpose !== 'authorization_state' && purpose !== 'credential')
      throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'purpose');
    if (recordId.length === 0 || recordId.length > 128)
      throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'recordId');
  }
}
