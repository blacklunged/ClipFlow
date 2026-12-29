import {
  OAuthError,
  YOUTUBE_OAUTH_SCOPES,
  type OAuthTokenSet,
} from '../../modules/publications/oauth.js';
import type {
  AuthorizationUrlInput,
  ChannelIdentity,
  CodeExchangeInput,
  OAuthProvider,
} from '../../modules/publications/oauth-provider.js';

// Endpoints and fields fixed by B05.01 (docs/contracts/youtube-data-api.md).
const DEFAULT_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DEFAULT_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
const DEFAULT_CHANNELS_ENDPOINT =
  'https://www.googleapis.com/youtube/v3/channels';

export interface GoogleOAuthProviderOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scopes?: readonly string[];
  readonly authEndpoint?: string;
  readonly tokenEndpoint?: string;
  readonly revokeEndpoint?: string;
  readonly channelsEndpoint?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

interface GoogleTokenResponse {
  readonly access_token?: unknown;
  readonly refresh_token?: unknown;
  readonly expires_in?: unknown;
  readonly scope?: unknown;
  readonly token_type?: unknown;
}

interface GoogleChannelsResponse {
  readonly items?: unknown;
}

// Live Google/YouTube adapter. It is never used in unit tests; the fake
// provider covers the state machine. Tokens and the resumable session URI are
// never logged.
export class GoogleOAuthProvider implements OAuthProvider {
  readonly platform = 'youtube' as const;
  readonly scopes: readonly string[];
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly authEndpoint: string;
  private readonly tokenEndpoint: string;
  private readonly revokeEndpoint: string;
  private readonly channelsEndpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GoogleOAuthProviderOptions) {
    if (
      options.clientId.trim().length === 0 ||
      options.clientSecret.length === 0
    )
      throw new OAuthError('OAUTH_NOT_CONFIGURED', 'googleClient');
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.scopes = options.scopes ?? [...YOUTUBE_OAUTH_SCOPES];
    this.authEndpoint = options.authEndpoint ?? DEFAULT_AUTH_ENDPOINT;
    this.tokenEndpoint = options.tokenEndpoint ?? DEFAULT_TOKEN_ENDPOINT;
    this.revokeEndpoint = options.revokeEndpoint ?? DEFAULT_REVOKE_ENDPOINT;
    this.channelsEndpoint =
      options.channelsEndpoint ?? DEFAULT_CHANNELS_ENDPOINT;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  authorizationUrl(input: AuthorizationUrlInput): string {
    const url = new URL(this.authEndpoint);
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', input.scopes.join(' '));
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('include_granted_scopes', 'true');
    url.searchParams.set('state', input.state);
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (input.promptConsent) url.searchParams.set('prompt', 'consent');
    if (input.loginHint) url.searchParams.set('login_hint', input.loginHint);
    return url.toString();
  }

  async exchangeCode(input: CodeExchangeInput): Promise<OAuthTokenSet> {
    const body = new URLSearchParams({
      code: input.code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: input.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: input.codeVerifier,
    });
    const response = await this.postToken(body, 'OAUTH_EXCHANGE_FAILED');
    return this.toTokenSet(response, this.scopes);
  }

  async refresh(input: { refreshToken: string }): Promise<OAuthTokenSet> {
    const body = new URLSearchParams({
      refresh_token: input.refreshToken,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      grant_type: 'refresh_token',
    });
    const response = await this.postToken(body, 'OAUTH_REFRESH_FAILED');
    return this.toTokenSet(response, this.scopes);
  }

  async revoke(input: { token: string }): Promise<void> {
    const body = new URLSearchParams({ token: input.token });
    const response = await this.request(
      this.revokeEndpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      },
      'OAUTH_REVOKE_FAILED',
    );
    if (!response.ok && response.status !== 400)
      throw new OAuthError('OAUTH_REVOKE_FAILED', String(response.status));
  }

  async resolveChannel(input: {
    accessToken: string;
  }): Promise<ChannelIdentity> {
    const url = new URL(this.channelsEndpoint);
    url.searchParams.set('part', 'snippet');
    url.searchParams.set('mine', 'true');
    url.searchParams.set('fields', 'items(id,snippet/title)');
    const response = await this.request(
      url.toString(),
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${input.accessToken}` },
      },
      'OAUTH_PROVIDER_RESPONSE_INVALID',
    );
    if (!response.ok)
      throw new OAuthError(
        'OAUTH_PROVIDER_RESPONSE_INVALID',
        String(response.status),
      );
    const payload = (await response.json().catch(() => undefined)) as
      | GoogleChannelsResponse
      | undefined;
    if (!payload || !Array.isArray(payload.items) || payload.items.length === 0)
      throw new OAuthError('OAUTH_PROVIDER_RESPONSE_INVALID', 'channels');
    const first = payload.items[0] as {
      id?: unknown;
      snippet?: { title?: unknown };
    };
    if (typeof first.id !== 'string' || first.id.length === 0)
      throw new OAuthError('OAUTH_PROVIDER_RESPONSE_INVALID', 'channelId');
    const title =
      typeof first.snippet?.title === 'string' && first.snippet.title.length > 0
        ? first.snippet.title
        : first.id;
    return { channelId: first.id, displayName: title };
  }

  private async postToken(
    body: URLSearchParams,
    errorCode: OAuthError['code'],
  ): Promise<GoogleTokenResponse> {
    const response = await this.request(
      this.tokenEndpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      },
      errorCode,
    );
    if (!response.ok) throw new OAuthError(errorCode, String(response.status));
    const payload = (await response.json().catch(() => undefined)) as
      | GoogleTokenResponse
      | undefined;
    if (!payload)
      throw new OAuthError('OAUTH_PROVIDER_RESPONSE_INVALID', 'token');
    return payload;
  }

  private toTokenSet(
    payload: GoogleTokenResponse,
    fallbackScopes: readonly string[],
  ): OAuthTokenSet {
    const accessToken = payload.access_token;
    const expiresIn = payload.expires_in;
    if (typeof accessToken !== 'string' || accessToken.length === 0)
      throw new OAuthError('OAUTH_PROVIDER_RESPONSE_INVALID', 'access_token');
    if (
      typeof expiresIn !== 'number' ||
      !Number.isSafeInteger(expiresIn) ||
      expiresIn <= 0
    )
      throw new OAuthError('OAUTH_PROVIDER_RESPONSE_INVALID', 'expires_in');
    const refreshToken =
      typeof payload.refresh_token === 'string' &&
      payload.refresh_token.length > 0
        ? payload.refresh_token
        : null;
    const scopes =
      typeof payload.scope === 'string' && payload.scope.trim().length > 0
        ? payload.scope.split(' ').filter((scope) => scope.length > 0)
        : [...fallbackScopes];
    const tokenType =
      typeof payload.token_type === 'string' && payload.token_type.length > 0
        ? payload.token_type
        : 'Bearer';
    return {
      accessToken,
      refreshToken,
      tokenType,
      expiresInSeconds: expiresIn,
      scopes,
    };
  }

  private async request(
    url: string,
    init: RequestInit,
    errorCode: OAuthError['code'],
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      const detail = error instanceof Error ? error.message : undefined;
      throw new OAuthError(errorCode, detail);
    } finally {
      clearTimeout(timer);
    }
  }
}
