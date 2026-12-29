import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  apiHost,
  apiPort,
  artifactStorageConfig,
  googleOAuthConfig,
  oauthEncryptionConfig,
  positiveInteger,
  remoteSourceConfig,
  sourceUrlKey,
} from './config.js';

describe('googleOAuthConfig', () => {
  it('stays unset until the client is configured', () => {
    assert.equal(googleOAuthConfig({}), undefined);
  });

  it('requires client id, secret and redirect uri together', () => {
    assert.throws(() =>
      googleOAuthConfig({ CLIPFLOW_YOUTUBE_CLIENT_ID: 'client' }),
    );
    const config = googleOAuthConfig({
      CLIPFLOW_YOUTUBE_CLIENT_ID: 'client',
      CLIPFLOW_YOUTUBE_CLIENT_SECRET: 'secret',
      CLIPFLOW_YOUTUBE_REDIRECT_URI:
        'https://clipflow.example/youtube/oauth/callback',
    });
    assert.equal(
      config?.redirectUri,
      'https://clipflow.example/youtube/oauth/callback',
    );
    assert.equal(config?.stateTtlMs, 10 * 60_000);
  });
});

describe('oauthEncryptionConfig', () => {
  const key = 'ab'.repeat(32);
  it('stays unset without a primary key', () => {
    assert.equal(oauthEncryptionConfig({}), undefined);
  });
  it('builds a keyring from the current key and retired keys', () => {
    const config = oauthEncryptionConfig({
      CLIPFLOW_OAUTH_ENCRYPTION_KEY_ID: 'v2',
      CLIPFLOW_OAUTH_ENCRYPTION_KEY: key,
      CLIPFLOW_OAUTH_ENCRYPTION_KEYS: JSON.stringify({ v1: 'cd'.repeat(32) }),
    });
    assert.ok(config);
    assert.equal(config?.currentKeyId, 'v2');
    assert.deepEqual([...config.keys.keys()].sort(), ['v1', 'v2']);
  });
  it('rejects malformed keys and duplicate key ids', () => {
    assert.throws(() =>
      oauthEncryptionConfig({ CLIPFLOW_OAUTH_ENCRYPTION_KEY: 'short' }),
    );
    assert.throws(() =>
      oauthEncryptionConfig({
        CLIPFLOW_OAUTH_ENCRYPTION_KEY: key,
        CLIPFLOW_OAUTH_ENCRYPTION_KEYS: JSON.stringify({ v1: key }),
      }),
    );
  });
});

describe('apiPort', () => {
  it('uses the default and accepts a configured port', () => {
    assert.equal(apiPort(undefined), 3000);
    assert.equal(apiPort('8080'), 8080);
  });

  it('rejects invalid and out-of-range ports', () => {
    assert.throws(() => apiPort('0'));
    assert.throws(() => apiPort('65536'));
    assert.throws(() => apiPort('abc'));
  });
});

describe('apiHost', () => {
  it('uses loopback by default and accepts explicit bind addresses', () => {
    assert.equal(apiHost(undefined), '127.0.0.1');
    assert.equal(apiHost(' 0.0.0.0 '), '0.0.0.0');
    assert.equal(apiHost('::'), '::');
  });

  it('rejects whitespace and control characters', () => {
    assert.throws(() => apiHost('127.0.0.1 localhost'));
    assert.throws(() => apiHost('127.0.0.1\nlocalhost'));
    assert.throws(() => apiHost(`127.0.0.1${String.fromCharCode(0)}localhost`));
  });
});

describe('positiveInteger', () => {
  it('uses a fallback and accepts bounded positive configuration values', () => {
    assert.equal(positiveInteger(undefined, 1024, 'SIZE'), 1024);
    assert.equal(positiveInteger('4096', 1024, 'SIZE', 8192), 4096);
  });

  it('rejects zero, fractions and values above the limit', () => {
    assert.throws(() => positiveInteger('0', 1024, 'SIZE'));
    assert.throws(() => positiveInteger('1.5', 1024, 'SIZE'));
    assert.throws(() => positiveInteger('9000', 1024, 'SIZE', 8192));
    assert.throws(() => positiveInteger('abc', 1024, 'SIZE'));
  });
});

describe('remoteSourceConfig', () => {
  it('uses bounded defaults and accepts complete overrides', () => {
    const defaults = remoteSourceConfig({});
    assert.equal(defaults.maxBytes, 2 * 1024 * 1024 * 1024);
    assert.equal(defaults.timeoutMs, 30 * 60_000);
    assert.equal(defaults.idleTimeoutMs, 30_000);
    assert.equal(defaults.maxRedirects, 5);
    assert.equal(defaults.minFreeDiskBytes, 256 * 1024 * 1024);
    const configured = remoteSourceConfig({
      CLIPFLOW_REMOTE_MAX_BYTES: '1234',
      CLIPFLOW_REMOTE_TIMEOUT_MS: '9000',
      CLIPFLOW_REMOTE_IDLE_TIMEOUT_MS: '800',
      CLIPFLOW_REMOTE_MAX_REDIRECTS: '0',
      CLIPFLOW_REMOTE_MAX_HEADER_BYTES: '4096',
      CLIPFLOW_SOURCE_CREDENTIAL_TTL_MS: '5000',
      CLIPFLOW_MIN_FREE_DISK_BYTES: '1048576',
    });
    assert.equal(configured.maxRedirects, 0);
    assert.equal(configured.minFreeDiskBytes, 1_048_576);
  });

  it('rejects idle time beyond the overall timeout and invalid redirects', () => {
    assert.throws(() =>
      remoteSourceConfig({
        CLIPFLOW_REMOTE_TIMEOUT_MS: '1000',
        CLIPFLOW_REMOTE_IDLE_TIMEOUT_MS: '1001',
      }),
    );
    assert.throws(() =>
      remoteSourceConfig({ CLIPFLOW_REMOTE_MAX_REDIRECTS: '21' }),
    );
  });
});

describe('sourceUrlKey', () => {
  it('accepts 32-byte hex and base64url values', () => {
    const hex = 'ab'.repeat(32);
    assert.deepEqual(
      sourceUrlKey({ CLIPFLOW_SOURCE_URL_KEY: hex }),
      Buffer.from(hex, 'hex'),
    );
    assert.deepEqual(
      sourceUrlKey({
        CLIPFLOW_SOURCE_URL_KEY: Buffer.alloc(32, 7).toString('base64url'),
      }),
      Buffer.alloc(32, 7),
    );
  });

  it('rejects missing or incorrectly sized keys', () => {
    assert.equal(sourceUrlKey({}), undefined);
    assert.throws(() => sourceUrlKey({ CLIPFLOW_SOURCE_URL_KEY: 'secret' }));
    assert.throws(() =>
      sourceUrlKey({ CLIPFLOW_SOURCE_URL_KEY: '00'.repeat(31) }),
    );
  });
});

describe('artifactStorageConfig', () => {
  it('uses local storage by default and accepts an explicit S3 backend', () => {
    assert.deepEqual(artifactStorageConfig({}), { backend: 'local' });
    const configured = artifactStorageConfig({
      CLIPFLOW_ARTIFACT_STORAGE_BACKEND: 's3',
      CLIPFLOW_S3_ENDPOINT: 'http://minio:9000',
      CLIPFLOW_S3_REGION: 'us-east-1',
      CLIPFLOW_S3_ACCESS_KEY_ID: 'access',
      CLIPFLOW_S3_SECRET_ACCESS_KEY: 'secret',
      CLIPFLOW_ARTIFACT_BUCKET: 'clipflow',
      CLIPFLOW_ARTIFACT_PREFIX: 'media',
      CLIPFLOW_S3_FORCE_PATH_STYLE: 'false',
      CLIPFLOW_S3_PART_SIZE_BYTES: '5242880',
      CLIPFLOW_S3_MAX_RETRIES: '2',
    });
    assert.equal(configured.backend, 's3');
    if (configured.backend !== 's3') throw new Error('expected S3');
    assert.equal(configured.bucket, 'clipflow');
    assert.equal(configured.prefix, 'media');
    assert.equal(configured.forcePathStyle, false);
    assert.equal(configured.partSizeBytes, 5_242_880);
    assert.equal(configured.maxRetries, 2);
  });

  it('rejects incomplete or invalid S3 settings before bootstrap', () => {
    assert.throws(() =>
      artifactStorageConfig({ CLIPFLOW_ARTIFACT_STORAGE_BACKEND: 'ftp' }),
    );
    assert.throws(() =>
      artifactStorageConfig({
        CLIPFLOW_ARTIFACT_STORAGE_BACKEND: 's3',
        CLIPFLOW_S3_ENDPOINT: 'http://minio:9000',
      }),
    );
    assert.throws(() =>
      artifactStorageConfig({
        CLIPFLOW_ARTIFACT_STORAGE_BACKEND: 's3',
        CLIPFLOW_S3_ENDPOINT: 'http://minio:9000',
        CLIPFLOW_S3_REGION: 'us-east-1',
        CLIPFLOW_S3_ACCESS_KEY_ID: 'access',
        CLIPFLOW_S3_SECRET_ACCESS_KEY: 'secret',
        CLIPFLOW_ARTIFACT_BUCKET: 'clipflow',
        CLIPFLOW_S3_FORCE_PATH_STYLE: 'yes',
      }),
    );
  });
});
