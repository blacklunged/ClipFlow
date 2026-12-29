import { createHash, randomBytes } from 'node:crypto';

// Minimal scope set for upload and read-only verification, per the fixed
// contract in docs/contracts/youtube-data-api.md (B05.01).
export const YOUTUBE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
] as const;

export type SocialAccountStatus =
  'active' | 'authorization_required' | 'restricted' | 'revoked';

export type OAuthErrorCode =
  | 'OAUTH_NOT_CONFIGURED'
  | 'OAUTH_ACCOUNT_NOT_FOUND'
  | 'OAUTH_ACCOUNT_CONFLICT'
  | 'OAUTH_INVALID_REQUEST'
  | 'OAUTH_INVALID_STATE'
  | 'OAUTH_AUTHORIZATION_REQUIRED'
  | 'OAUTH_EXCHANGE_FAILED'
  | 'OAUTH_REFRESH_FAILED'
  | 'OAUTH_REVOKE_FAILED'
  | 'OAUTH_PROVIDER_RESPONSE_INVALID'
  | 'OAUTH_CREDENTIAL_INVALID';

export class OAuthError extends Error {
  constructor(
    readonly code: OAuthErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'OAuthError';
  }
}

export interface SocialAccount {
  readonly id: string;
  readonly platform: 'youtube';
  readonly externalChannelId: string;
  readonly displayName: string;
  readonly status: SocialAccountStatus;
}

export interface OAuthTokenSet {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly tokenType: string;
  readonly expiresInSeconds: number;
  readonly scopes: readonly string[];
}

export interface OAuthCredentialMaterial {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly tokenType: string;
  readonly accessTokenExpiresAtUtc: string;
  readonly scopes: readonly string[];
}

// Operator-facing view. It never carries access or refresh tokens.
export interface OAuthCredentialMetadata {
  readonly accountId: string;
  readonly scopes: readonly string[];
  readonly tokenType: string;
  readonly accessTokenExpiresAtUtc: string;
  readonly refreshTokenPresent: boolean;
  readonly revoked: boolean;
  readonly status: SocialAccountStatus;
  readonly updatedAtUtc: string;
}

export interface AuthorizationStart {
  readonly authorizationUrl: string;
  readonly state: string;
  readonly expiresAtUtc: string;
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function requireOAuthIdentifier(value: string, field: string): void {
  if (!identifier.test(value))
    throw new OAuthError('OAUTH_INVALID_REQUEST', field);
}

export function requireScopes(scopes: readonly string[]): readonly string[] {
  if (scopes.length === 0)
    throw new OAuthError('OAUTH_INVALID_REQUEST', 'scopes');
  const unique = [...new Set(scopes)];
  if (unique.length !== scopes.length)
    throw new OAuthError('OAUTH_INVALID_REQUEST', 'scopes.duplicate');
  for (const scope of unique) {
    if (!isOAuthScope(scope))
      throw new OAuthError('OAUTH_INVALID_REQUEST', 'scopes.value');
  }
  return unique;
}

export function isOAuthScope(value: string): boolean {
  if (value.length === 0 || value.length > 2048) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function parseUtc(value: string, field: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || !value.endsWith('Z'))
    throw new OAuthError('OAUTH_INVALID_REQUEST', field);
  return timestamp;
}

function base64Url(bytes: number): string {
  return randomBytes(bytes).toString('base64url');
}

// RFC 7636 PKCE. The verifier stays on the server and is stored encrypted.
export function createCodeVerifier(): string {
  return base64Url(32);
}

export function codeChallengeFromVerifier(verifier: string): string {
  if (!isCodeVerifier(verifier))
    throw new OAuthError('OAUTH_INVALID_REQUEST', 'codeVerifier');
  return createHash('sha256').update(verifier).digest('base64url');
}

export function isCodeVerifier(value: string): boolean {
  return /^[A-Za-z0-9._~-]{43,128}$/.test(value);
}

// The raw state is returned to the caller once and persisted only as a hash.
export function createAuthorizationState(): string {
  return base64Url(32);
}

export function hashAuthorizationState(state: string): string {
  if (state.length === 0)
    throw new OAuthError('OAUTH_INVALID_REQUEST', 'state');
  return createHash('sha256').update(state).digest('hex');
}

export function accessTokenExpiresAtUtc(
  expiresInSeconds: number,
  now: Date,
): string {
  if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds <= 0)
    throw new OAuthError('OAUTH_INVALID_REQUEST', 'expiresInSeconds');
  return new Date(now.getTime() + expiresInSeconds * 1000).toISOString();
}

// A small skew keeps a token from expiring mid-request.
export function isAccessTokenUsable(
  accessTokenExpiresAtUtc: string,
  now: Date,
  skewMs: number,
): boolean {
  const expiresAt = parseUtc(
    accessTokenExpiresAtUtc,
    'accessTokenExpiresAtUtc',
  );
  return expiresAt - skewMs > now.getTime();
}

export function tokenSetToMaterial(
  tokenSet: OAuthTokenSet,
  now: Date,
): OAuthCredentialMaterial {
  if (tokenSet.accessToken.length === 0)
    throw new OAuthError('OAUTH_PROVIDER_RESPONSE_INVALID', 'accessToken');
  if (tokenSet.refreshToken !== null && tokenSet.refreshToken.length === 0)
    throw new OAuthError('OAUTH_PROVIDER_RESPONSE_INVALID', 'refreshToken');
  const scopes = requireScopes(tokenSet.scopes);
  if (tokenSet.tokenType.length === 0)
    throw new OAuthError('OAUTH_PROVIDER_RESPONSE_INVALID', 'tokenType');
  return {
    accessToken: tokenSet.accessToken,
    refreshToken: tokenSet.refreshToken,
    tokenType: tokenSet.tokenType,
    accessTokenExpiresAtUtc: accessTokenExpiresAtUtc(
      tokenSet.expiresInSeconds,
      now,
    ),
    scopes,
  };
}
