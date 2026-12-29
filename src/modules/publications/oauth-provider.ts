import type { OAuthTokenSet } from './oauth.js';

export interface AuthorizationUrlInput {
  readonly state: string;
  readonly codeChallenge: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly loginHint?: string;
  readonly promptConsent: boolean;
}

export interface CodeExchangeInput {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
}

export interface ChannelIdentity {
  readonly channelId: string;
  readonly displayName: string;
}

// The publishing domain depends only on this port. Google-specific HTTP lives
// in infrastructure/http/google-oauth-provider.ts; tests use a fake provider.
export interface OAuthProvider {
  readonly platform: 'youtube';
  readonly scopes: readonly string[];
  authorizationUrl(input: AuthorizationUrlInput): string;
  exchangeCode(input: CodeExchangeInput): Promise<OAuthTokenSet>;
  refresh(input: { readonly refreshToken: string }): Promise<OAuthTokenSet>;
  revoke(input: { readonly token: string }): Promise<void>;
  resolveChannel(input: {
    readonly accessToken: string;
  }): Promise<ChannelIdentity>;
}
