import {
  codeChallengeFromVerifier,
  isCodeVerifier,
  OAuthError,
  YOUTUBE_OAUTH_SCOPES,
  type OAuthTokenSet,
} from './oauth.js';
import type {
  AuthorizationUrlInput,
  ChannelIdentity,
  CodeExchangeInput,
  OAuthProvider,
} from './oauth-provider.js';

export interface FakeOAuthProviderOptions {
  readonly scopes?: readonly string[];
  readonly accessTokenTtlSeconds?: number;
  readonly channel?: ChannelIdentity;
  readonly failChannelResolution?: boolean;
  readonly includeRefreshToken?: boolean;
}

// Deterministic provider for unit and integration tests. It verifies the PKCE
// challenge, rotates tokens on refresh and records revoked tokens. It never
// talks to the network and is never wired into a production deployment.
export class FakeOAuthProvider implements OAuthProvider {
  readonly platform = 'youtube' as const;
  readonly scopes: readonly string[];
  private readonly challenges = new Set<string>();
  private readonly revoked = new Set<string>();
  private readonly channel: ChannelIdentity;
  private readonly failChannelResolution: boolean;
  private readonly includeRefreshToken: boolean;
  private accessTokenTtlSeconds: number;
  private counter = 0;

  constructor(options: FakeOAuthProviderOptions = {}) {
    this.scopes = options.scopes ?? [...YOUTUBE_OAUTH_SCOPES];
    this.accessTokenTtlSeconds = options.accessTokenTtlSeconds ?? 3600;
    this.channel = options.channel ?? {
      channelId: 'UC_fake_channel',
      displayName: 'Fake Channel',
    };
    this.failChannelResolution = options.failChannelResolution ?? false;
    this.includeRefreshToken = options.includeRefreshToken ?? true;
  }

  setAccessTokenTtlSeconds(seconds: number): void {
    if (!Number.isSafeInteger(seconds) || seconds <= 0)
      throw new OAuthError('OAUTH_INVALID_REQUEST', 'accessTokenTtlSeconds');
    this.accessTokenTtlSeconds = seconds;
  }

  authorizationUrl(input: AuthorizationUrlInput): string {
    this.challenges.add(input.codeChallenge);
    const url = new URL('https://fake.local/oauth/authorize');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', input.state);
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('scope', input.scopes.join(' '));
    if (input.loginHint) url.searchParams.set('login_hint', input.loginHint);
    if (input.promptConsent) url.searchParams.set('prompt', 'consent');
    return url.toString();
  }

  async exchangeCode(input: CodeExchangeInput): Promise<OAuthTokenSet> {
    if (!isCodeVerifier(input.codeVerifier))
      throw new OAuthError('OAUTH_EXCHANGE_FAILED', 'codeVerifier');
    const challenge = codeChallengeFromVerifier(input.codeVerifier);
    if (!this.challenges.delete(challenge))
      throw new OAuthError('OAUTH_EXCHANGE_FAILED', 'pkce');
    if (input.code.trim().length === 0)
      throw new OAuthError('OAUTH_EXCHANGE_FAILED', 'code');
    return this.issueTokens(true);
  }

  async refresh(input: { refreshToken: string }): Promise<OAuthTokenSet> {
    if (this.revoked.has(input.refreshToken))
      throw new OAuthError('OAUTH_REFRESH_FAILED', 'revoked');
    return this.issueTokens(true);
  }

  async revoke(input: { token: string }): Promise<void> {
    this.revoked.add(input.token);
  }

  async resolveChannel(input: {
    accessToken: string;
  }): Promise<ChannelIdentity> {
    if (this.failChannelResolution)
      throw new OAuthError('OAUTH_PROVIDER_RESPONSE_INVALID', 'channel');
    if (this.revoked.has(input.accessToken))
      throw new OAuthError('OAUTH_PROVIDER_RESPONSE_INVALID', 'revoked');
    return this.channel;
  }

  isRevoked(token: string): boolean {
    return this.revoked.has(token);
  }

  private issueTokens(rotateRefresh: boolean): OAuthTokenSet {
    this.counter += 1;
    return {
      accessToken: `fake-access-${this.counter}`,
      refreshToken:
        rotateRefresh && this.includeRefreshToken
          ? `fake-refresh-${this.counter}`
          : null,
      tokenType: 'Bearer',
      expiresInSeconds: this.accessTokenTtlSeconds,
      scopes: [...this.scopes],
    };
  }
}
