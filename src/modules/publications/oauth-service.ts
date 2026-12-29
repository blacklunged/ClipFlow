import {
  type AuthorizationStart,
  codeChallengeFromVerifier,
  createAuthorizationState,
  createCodeVerifier,
  hashAuthorizationState,
  isAccessTokenUsable,
  type OAuthCredentialMaterial,
  type OAuthCredentialMetadata,
  OAuthError,
  parseUtc,
  requireOAuthIdentifier,
  requireScopes,
  type OAuthTokenSet,
  tokenSetToMaterial,
} from './oauth.js';
import type { OAuthProvider } from './oauth-provider.js';
import type { OAuthRepository } from './oauth-repository.js';

export interface OAuthServiceOptions {
  readonly repository: OAuthRepository;
  readonly provider: OAuthProvider;
  readonly redirectUri: string;
  readonly stateTtlMs: number;
  readonly accessTokenRefreshSkewMs: number;
  readonly now?: () => Date;
}

export interface StartAuthorizationInput {
  readonly accountId: string;
  readonly loginHint?: string;
  readonly promptConsent?: boolean;
}

export interface CompleteAuthorizationInput {
  readonly code: string;
  readonly state: string;
}

export class OAuthService {
  private readonly repository: OAuthRepository;
  private readonly provider: OAuthProvider;
  private readonly redirectUri: string;
  private readonly stateTtlMs: number;
  private readonly accessTokenRefreshSkewMs: number;
  private readonly now: () => Date;

  constructor(options: OAuthServiceOptions) {
    if (options.redirectUri.trim().length === 0)
      throw new OAuthError('OAUTH_NOT_CONFIGURED', 'redirectUri');
    if (!Number.isSafeInteger(options.stateTtlMs) || options.stateTtlMs <= 0)
      throw new OAuthError('OAUTH_NOT_CONFIGURED', 'stateTtlMs');
    if (
      !Number.isSafeInteger(options.accessTokenRefreshSkewMs) ||
      options.accessTokenRefreshSkewMs < 0
    )
      throw new OAuthError('OAUTH_NOT_CONFIGURED', 'accessTokenRefreshSkewMs');
    this.repository = options.repository;
    this.provider = options.provider;
    this.redirectUri = options.redirectUri;
    this.stateTtlMs = options.stateTtlMs;
    this.accessTokenRefreshSkewMs = options.accessTokenRefreshSkewMs;
    this.now = options.now ?? (() => new Date());
  }

  async startAuthorization(
    input: StartAuthorizationInput,
  ): Promise<AuthorizationStart> {
    requireOAuthIdentifier(input.accountId, 'accountId');
    const account = await this.repository.getAccount(input.accountId);
    if (!account)
      throw new OAuthError('OAUTH_ACCOUNT_NOT_FOUND', input.accountId);
    const scopes = requireScopes(this.provider.scopes);
    const state = createAuthorizationState();
    const codeVerifier = createCodeVerifier();
    const codeChallenge = codeChallengeFromVerifier(codeVerifier);
    const now = this.now();
    const expiresAtUtc = new Date(
      now.getTime() + this.stateTtlMs,
    ).toISOString();
    await this.repository.saveAuthorizationState({
      stateHash: hashAuthorizationState(state),
      accountId: input.accountId,
      codeVerifier,
      scopes,
      redirectUri: this.redirectUri,
      createdAtUtc: now.toISOString(),
      expiresAtUtc,
    });
    const authorizationUrl = this.provider.authorizationUrl({
      state,
      codeChallenge,
      redirectUri: this.redirectUri,
      scopes,
      loginHint: input.loginHint,
      promptConsent: input.promptConsent ?? true,
    });
    return { authorizationUrl, state, expiresAtUtc };
  }

  async completeAuthorization(
    input: CompleteAuthorizationInput,
  ): Promise<OAuthCredentialMetadata> {
    if (input.code.trim().length === 0)
      throw new OAuthError('OAUTH_INVALID_REQUEST', 'code');
    if (input.state.trim().length === 0)
      throw new OAuthError('OAUTH_INVALID_STATE');
    const now = this.now();
    const consumed = await this.repository.consumeAuthorizationState(
      hashAuthorizationState(input.state),
      now.toISOString(),
    );
    if (!consumed) throw new OAuthError('OAUTH_INVALID_STATE');

    const tokenSet = await this.exchangeCode(
      input.code,
      consumed.codeVerifier,
      consumed.redirectUri,
    );
    const material = tokenSetToMaterial(tokenSet, now);
    const identity = await this.resolveChannel(material.accessToken);
    const nowUtc = now.toISOString();
    await this.repository.confirmAccountChannel({
      accountId: consumed.accountId,
      channelId: identity.channelId,
      displayName: identity.displayName,
      nowUtc,
    });
    await this.repository.saveCredential(consumed.accountId, material, nowUtc);
    await this.repository.setAccountStatus(
      consumed.accountId,
      'active',
      nowUtc,
    );
    return this.metadataOrThrow(consumed.accountId);
  }

  async credentialMetadata(
    accountId: string,
  ): Promise<OAuthCredentialMetadata> {
    requireOAuthIdentifier(accountId, 'accountId');
    return this.metadataOrThrow(accountId);
  }

  // Returns a usable access token for the upload adapter. It refreshes on
  // demand and refuses to serve callers without a valid credential.
  async ensureAccessToken(accountId: string): Promise<string> {
    requireOAuthIdentifier(accountId, 'accountId');
    const now = this.now();
    const material = await this.repository.loadCredential(accountId);
    if (!material)
      throw new OAuthError('OAUTH_AUTHORIZATION_REQUIRED', accountId);
    const metadata = await this.repository.credentialMetadata(accountId);
    if (metadata?.revoked)
      throw new OAuthError('OAUTH_AUTHORIZATION_REQUIRED', accountId);
    if (
      isAccessTokenUsable(
        material.accessTokenExpiresAtUtc,
        now,
        this.accessTokenRefreshSkewMs,
      )
    )
      return material.accessToken;
    if (material.refreshToken === null) {
      await this.repository.setAccountStatus(
        accountId,
        'authorization_required',
        now.toISOString(),
      );
      throw new OAuthError('OAUTH_AUTHORIZATION_REQUIRED', accountId);
    }
    let refreshed: OAuthTokenSet;
    try {
      refreshed = await this.provider.refresh({
        refreshToken: material.refreshToken,
      });
    } catch (error) {
      await this.repository.setAccountStatus(
        accountId,
        'authorization_required',
        now.toISOString(),
      );
      throw wrapProviderError('OAUTH_REFRESH_FAILED', error);
    }
    const refreshedMaterial = tokenSetToMaterial(refreshed, now);
    const merged: OAuthCredentialMaterial = {
      ...refreshedMaterial,
      // A refresh response may omit the refresh token; keep the stored one.
      refreshToken: refreshedMaterial.refreshToken ?? material.refreshToken,
    };
    await this.repository.saveCredential(accountId, merged, now.toISOString());
    return merged.accessToken;
  }

  async revokeAuthorization(accountId: string): Promise<void> {
    requireOAuthIdentifier(accountId, 'accountId');
    const material = await this.repository.loadCredential(accountId);
    const nowUtc = this.now().toISOString();
    if (!material) {
      await this.repository.revokeCredential(accountId, nowUtc);
      await this.repository.setAccountStatus(accountId, 'revoked', nowUtc);
      return;
    }
    const token = material.refreshToken ?? material.accessToken;
    let failure: unknown;
    try {
      await this.provider.revoke({ token });
    } catch (error) {
      failure = error;
    }
    // A local revoke always applies so the channel stops uploading even if the
    // remote call failed.
    await this.repository.revokeCredential(accountId, nowUtc);
    await this.repository.setAccountStatus(accountId, 'revoked', nowUtc);
    if (failure !== undefined)
      throw wrapProviderError('OAUTH_REVOKE_FAILED', failure);
  }

  private async metadataOrThrow(
    accountId: string,
  ): Promise<OAuthCredentialMetadata> {
    const account = await this.repository.getAccount(accountId);
    if (!account) throw new OAuthError('OAUTH_ACCOUNT_NOT_FOUND', accountId);
    const metadata = await this.repository.credentialMetadata(accountId);
    if (!metadata)
      throw new OAuthError('OAUTH_AUTHORIZATION_REQUIRED', accountId);
    // Validate stored expiry before exposing it.
    parseUtc(metadata.accessTokenExpiresAtUtc, 'accessTokenExpiresAtUtc');
    return {
      accountId,
      scopes: metadata.scopes,
      tokenType: metadata.tokenType,
      accessTokenExpiresAtUtc: metadata.accessTokenExpiresAtUtc,
      refreshTokenPresent: metadata.refreshTokenPresent,
      revoked: metadata.revoked,
      status: account.status,
      updatedAtUtc: metadata.updatedAtUtc,
    };
  }

  private async exchangeCode(
    code: string,
    codeVerifier: string,
    redirectUri: string,
  ): Promise<OAuthTokenSet> {
    try {
      return await this.provider.exchangeCode({
        code,
        codeVerifier,
        redirectUri,
      });
    } catch (error) {
      throw wrapProviderError('OAUTH_EXCHANGE_FAILED', error);
    }
  }

  private async resolveChannel(accessToken: string) {
    try {
      return await this.provider.resolveChannel({ accessToken });
    } catch (error) {
      throw wrapProviderError('OAUTH_PROVIDER_RESPONSE_INVALID', error);
    }
  }
}

function wrapProviderError(
  code: OAuthError['code'],
  error: unknown,
): OAuthError {
  const detail = error instanceof Error ? error.message : undefined;
  return new OAuthError(code, detail);
}
