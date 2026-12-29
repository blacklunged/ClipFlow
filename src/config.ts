export function apiPort(value: string | undefined): number {
  const port = value === undefined ? 3000 : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535');
  }
  return port;
}

export function apiHost(value: string | undefined): string {
  const host = value?.trim() || '127.0.0.1';
  if (
    [...host].some(
      (character) =>
        character.trim() === '' ||
        character.charCodeAt(0) < 32 ||
        character.charCodeAt(0) === 127,
    )
  )
    throw new Error(
      'CLIPFLOW_API_HOST must not contain whitespace or control characters',
    );
  return host;
}

export function positiveInteger(
  value: string | undefined,
  fallback: number,
  label: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value.trim()))
    throw new Error(`${label} must be an integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maximum)
    throw new Error(`${label} must be an integer from 1 to ${maximum}`);
  return parsed;
}

export interface RemoteSourceConfig {
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly maxRedirects: number;
  readonly maxHeaderBytes: number;
  readonly credentialTtlMs: number;
  readonly minFreeDiskBytes: number;
}

function nonnegativeInteger(
  value: string | undefined,
  fallback: number,
  label: string,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value.trim()))
    throw new Error(`${label} must be an integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximum)
    throw new Error(`${label} must be an integer from 0 to ${maximum}`);
  return parsed;
}

export function remoteSourceConfig(
  env: NodeJS.ProcessEnv = process.env,
): RemoteSourceConfig {
  const maxBytes = positiveInteger(
    env.CLIPFLOW_REMOTE_MAX_BYTES,
    2 * 1024 * 1024 * 1024,
    'CLIPFLOW_REMOTE_MAX_BYTES',
  );
  const timeoutMs = positiveInteger(
    env.CLIPFLOW_REMOTE_TIMEOUT_MS,
    30 * 60_000,
    'CLIPFLOW_REMOTE_TIMEOUT_MS',
    24 * 60 * 60_000,
  );
  const idleTimeoutMs = positiveInteger(
    env.CLIPFLOW_REMOTE_IDLE_TIMEOUT_MS,
    30_000,
    'CLIPFLOW_REMOTE_IDLE_TIMEOUT_MS',
    timeoutMs,
  );
  if (idleTimeoutMs > timeoutMs)
    throw new Error(
      'CLIPFLOW_REMOTE_IDLE_TIMEOUT_MS must not exceed CLIPFLOW_REMOTE_TIMEOUT_MS',
    );
  return {
    maxBytes,
    timeoutMs,
    idleTimeoutMs,
    maxRedirects: nonnegativeInteger(
      env.CLIPFLOW_REMOTE_MAX_REDIRECTS,
      5,
      'CLIPFLOW_REMOTE_MAX_REDIRECTS',
      20,
    ),
    maxHeaderBytes: positiveInteger(
      env.CLIPFLOW_REMOTE_MAX_HEADER_BYTES,
      64 * 1024,
      'CLIPFLOW_REMOTE_MAX_HEADER_BYTES',
      1024 * 1024,
    ),
    credentialTtlMs: positiveInteger(
      env.CLIPFLOW_SOURCE_CREDENTIAL_TTL_MS,
      60 * 60_000,
      'CLIPFLOW_SOURCE_CREDENTIAL_TTL_MS',
      7 * 24 * 60 * 60_000,
    ),
    minFreeDiskBytes: positiveInteger(
      env.CLIPFLOW_MIN_FREE_DISK_BYTES,
      256 * 1024 * 1024,
      'CLIPFLOW_MIN_FREE_DISK_BYTES',
    ),
  };
}

export type ArtifactStorageConfig =
  | { readonly backend: 'local' }
  | {
      readonly backend: 's3';
      readonly endpoint: string;
      readonly region: string;
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
      readonly bucket: string;
      readonly prefix: string;
      readonly forcePathStyle: boolean;
      readonly timeoutMs: number;
      readonly partSizeBytes: number;
      readonly maxRetries: number;
    };

function booleanValue(
  value: string | undefined,
  fallback: boolean,
  label: string,
): boolean {
  if (value === undefined) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${label} must be true or false`);
}

export function artifactStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): ArtifactStorageConfig {
  const backend = env.CLIPFLOW_ARTIFACT_STORAGE_BACKEND?.trim() || 'local';
  if (backend === 'local') return { backend: 'local' };
  if (backend !== 's3')
    throw new Error('CLIPFLOW_ARTIFACT_STORAGE_BACKEND must be local or s3');
  const endpoint = env.CLIPFLOW_S3_ENDPOINT?.trim();
  const region = env.CLIPFLOW_S3_REGION?.trim();
  const accessKeyId = env.CLIPFLOW_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.CLIPFLOW_S3_SECRET_ACCESS_KEY?.trim();
  const bucket = env.CLIPFLOW_ARTIFACT_BUCKET?.trim();
  if (!endpoint || !region || !accessKeyId || !secretAccessKey || !bucket)
    throw new Error(
      'CLIPFLOW_S3_ENDPOINT, CLIPFLOW_S3_REGION, CLIPFLOW_S3_ACCESS_KEY_ID, CLIPFLOW_S3_SECRET_ACCESS_KEY and CLIPFLOW_ARTIFACT_BUCKET must be set together',
    );
  const sessionToken = env.CLIPFLOW_S3_SESSION_TOKEN?.trim();
  return {
    backend: 's3',
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
    bucket,
    prefix: env.CLIPFLOW_ARTIFACT_PREFIX?.trim() || 'artifacts',
    forcePathStyle: booleanValue(
      env.CLIPFLOW_S3_FORCE_PATH_STYLE,
      true,
      'CLIPFLOW_S3_FORCE_PATH_STYLE',
    ),
    timeoutMs: positiveInteger(
      env.CLIPFLOW_S3_TIMEOUT_MS,
      60_000,
      'CLIPFLOW_S3_TIMEOUT_MS',
    ),
    partSizeBytes: positiveInteger(
      env.CLIPFLOW_S3_PART_SIZE_BYTES,
      8 * 1024 * 1024,
      'CLIPFLOW_S3_PART_SIZE_BYTES',
      1024 * 1024 * 1024,
    ),
    maxRetries: nonnegativeInteger(
      env.CLIPFLOW_S3_MAX_RETRIES,
      3,
      'CLIPFLOW_S3_MAX_RETRIES',
      10,
    ),
  };
}

export function sourceUrlKey(
  env: NodeJS.ProcessEnv = process.env,
): Buffer | undefined {
  const raw = env.CLIPFLOW_SOURCE_URL_KEY?.trim();
  if (!raw) return undefined;
  let key: Buffer;
  if (/^[a-f0-9]{64}$/i.test(raw)) key = Buffer.from(raw, 'hex');
  else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw))
    key = Buffer.from(raw.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  else throw new Error('CLIPFLOW_SOURCE_URL_KEY must be hex or base64 data');
  if (key.byteLength !== 32)
    throw new Error('CLIPFLOW_SOURCE_URL_KEY must decode to 32 bytes');
  return key;
}

export function sourceUrlKeyId(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const value = env.CLIPFLOW_SOURCE_URL_KEY_ID?.trim();
  return value || 'v1';
}

export interface GoogleOAuthConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly timeoutMs: number;
  readonly stateTtlMs: number;
  readonly accessTokenRefreshSkewMs: number;
}

// Returns undefined until the Google Cloud OAuth client is configured. Live
// authorization requires a project, a registered redirect origin and a managed
// channel; the fake provider is used for local and CI checks.
export function googleOAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
): GoogleOAuthConfig | undefined {
  const clientId = env.CLIPFLOW_YOUTUBE_CLIENT_ID?.trim();
  const clientSecret = env.CLIPFLOW_YOUTUBE_CLIENT_SECRET?.trim();
  const redirectUri = env.CLIPFLOW_YOUTUBE_REDIRECT_URI?.trim();
  if (!clientId && !clientSecret && !redirectUri) return undefined;
  if (!clientId || !clientSecret || !redirectUri)
    throw new Error(
      'CLIPFLOW_YOUTUBE_CLIENT_ID, CLIPFLOW_YOUTUBE_CLIENT_SECRET and CLIPFLOW_YOUTUBE_REDIRECT_URI must be set together',
    );
  return {
    clientId,
    clientSecret,
    redirectUri,
    timeoutMs: positiveInteger(
      env.CLIPFLOW_YOUTUBE_OAUTH_TIMEOUT_MS,
      30_000,
      'CLIPFLOW_YOUTUBE_OAUTH_TIMEOUT_MS',
    ),
    stateTtlMs: positiveInteger(
      env.CLIPFLOW_YOUTUBE_OAUTH_STATE_TTL_MS,
      10 * 60_000,
      'CLIPFLOW_YOUTUBE_OAUTH_STATE_TTL_MS',
      24 * 60 * 60_000,
    ),
    accessTokenRefreshSkewMs: nonnegativeInteger(
      env.CLIPFLOW_YOUTUBE_TOKEN_REFRESH_SKEW_MS,
      60_000,
      'CLIPFLOW_YOUTUBE_TOKEN_REFRESH_SKEW_MS',
      60 * 60_000,
    ),
  };
}

export interface YouTubeQuotaConfig {
  readonly projectDailyLimit: number;
  readonly projectPerMinuteLimit: number;
  readonly channelDailyLimit: number;
}

// Limits for the YouTube Video Uploads quota bucket. B05.01 fixed the project
// defaults; the local channel cap keeps a single channel from consuming the
// whole project budget. All three are explicit configuration, not magic
// constants in the scheduler.
export function youtubeQuotaConfig(
  env: NodeJS.ProcessEnv = process.env,
): YouTubeQuotaConfig {
  return {
    projectDailyLimit: positiveInteger(
      env.YOUTUBE_VIDEOS_INSERT_DAILY_LIMIT,
      100,
      'YOUTUBE_VIDEOS_INSERT_DAILY_LIMIT',
    ),
    projectPerMinuteLimit: positiveInteger(
      env.YOUTUBE_VIDEOS_INSERT_PER_MINUTE,
      100,
      'YOUTUBE_VIDEOS_INSERT_PER_MINUTE',
    ),
    channelDailyLimit: positiveInteger(
      env.YOUTUBE_VIDEOS_INSERT_CHANNEL_DAILY_LIMIT,
      100,
      'YOUTUBE_VIDEOS_INSERT_CHANNEL_DAILY_LIMIT',
    ),
  };
}

export interface OAuthEncryptionConfig {
  readonly currentKeyId: string;
  readonly keys: ReadonlyMap<string, Buffer>;
}

function decodeOAuthKey(raw: string, label: string): Buffer {
  let key: Buffer;
  if (/^[a-f0-9]{64}$/i.test(raw)) key = Buffer.from(raw, 'hex');
  else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw))
    key = Buffer.from(raw.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  else throw new Error(`${label} must be hex or base64 data`);
  if (key.byteLength !== 32)
    throw new Error(`${label} must decode to 32 bytes`);
  return key;
}

const keyIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

// A keyring keeps old keys available for decryption while all new secrets use
// the current key. Rotate by naming the new key as primary and moving the old
// one into CLIPFLOW_OAUTH_ENCRYPTION_KEYS.
export function oauthEncryptionConfig(
  env: NodeJS.ProcessEnv = process.env,
): OAuthEncryptionConfig | undefined {
  const currentRaw = env.CLIPFLOW_OAUTH_ENCRYPTION_KEY?.trim();
  if (!currentRaw) return undefined;
  const currentKeyId = env.CLIPFLOW_OAUTH_ENCRYPTION_KEY_ID?.trim() || 'v1';
  if (!keyIdPattern.test(currentKeyId))
    throw new Error('CLIPFLOW_OAUTH_ENCRYPTION_KEY_ID is invalid');
  const keys = new Map<string, Buffer>();
  keys.set(
    currentKeyId,
    decodeOAuthKey(currentRaw, 'CLIPFLOW_OAUTH_ENCRYPTION_KEY'),
  );
  const retiredRaw = env.CLIPFLOW_OAUTH_ENCRYPTION_KEYS?.trim();
  if (retiredRaw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(retiredRaw);
    } catch {
      throw new Error('CLIPFLOW_OAUTH_ENCRYPTION_KEYS must be a JSON object');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('CLIPFLOW_OAUTH_ENCRYPTION_KEYS must be a JSON object');
    for (const [keyId, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!keyIdPattern.test(keyId))
        throw new Error(
          `CLIPFLOW_OAUTH_ENCRYPTION_KEYS key ${keyId} is invalid`,
        );
      if (typeof value !== 'string' || value.trim().length === 0)
        throw new Error(
          `CLIPFLOW_OAUTH_ENCRYPTION_KEYS value ${keyId} is invalid`,
        );
      if (keys.has(keyId))
        throw new Error(`CLIPFLOW_OAUTH_ENCRYPTION_KEYS duplicates ${keyId}`);
      keys.set(
        keyId,
        decodeOAuthKey(value, `CLIPFLOW_OAUTH_ENCRYPTION_KEYS.${keyId}`),
      );
    }
  }
  return { currentKeyId, keys };
}
