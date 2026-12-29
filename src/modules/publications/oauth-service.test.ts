import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeOAuthProvider } from './fake-oauth-provider.js';
import {
  OAuthError,
  type OAuthCredentialMaterial,
  type SocialAccount,
  type SocialAccountStatus,
} from './oauth.js';
import type {
  AuthorizationStateRecord,
  ConfirmChannelInput,
  ConsumedAuthorizationState,
  CredentialMetadataRecord,
  OAuthRepository,
} from './oauth-repository.js';
import { OAuthService } from './oauth-service.js';

interface StoredCredential {
  material: OAuthCredentialMaterial;
  revokedAtUtc: string | null;
  updatedAtUtc: string;
}

// Test double. Secrets are kept in memory; the AES-GCM codec is exercised in
// oauth-credential-codec.test.ts and the SQL repository integration test.
class InMemoryOAuthRepository implements OAuthRepository {
  private readonly accounts = new Map<string, SocialAccount>();
  private readonly states = new Map<
    string,
    { record: AuthorizationStateRecord; consumed: boolean }
  >();
  private readonly credentials = new Map<string, StoredCredential>();

  seedAccount(account: SocialAccount): void {
    this.accounts.set(account.id, account);
  }

  async getAccount(accountId: string): Promise<SocialAccount | undefined> {
    return this.accounts.get(accountId);
  }

  async setAccountStatus(
    accountId: string,
    status: SocialAccountStatus,
  ): Promise<void> {
    const account = this.accounts.get(accountId);
    if (account) this.accounts.set(accountId, { ...account, status });
  }

  async confirmAccountChannel(input: ConfirmChannelInput): Promise<void> {
    const account = this.accounts.get(input.accountId);
    if (!account)
      throw new OAuthError('OAUTH_ACCOUNT_NOT_FOUND', input.accountId);
    this.accounts.set(input.accountId, {
      ...account,
      externalChannelId: input.channelId,
      displayName: input.displayName,
    });
  }

  async saveAuthorizationState(
    record: AuthorizationStateRecord,
  ): Promise<void> {
    this.states.set(record.stateHash, { record, consumed: false });
  }

  async consumeAuthorizationState(
    stateHash: string,
    nowUtc: string,
  ): Promise<ConsumedAuthorizationState | undefined> {
    const entry = this.states.get(stateHash);
    if (!entry || entry.consumed) return undefined;
    if (Date.parse(entry.record.expiresAtUtc) <= Date.parse(nowUtc))
      return undefined;
    entry.consumed = true;
    return {
      accountId: entry.record.accountId,
      codeVerifier: entry.record.codeVerifier,
      scopes: entry.record.scopes,
      redirectUri: entry.record.redirectUri,
    };
  }

  async deleteExpiredAuthorizationStates(beforeUtc: string): Promise<number> {
    let removed = 0;
    for (const [key, entry] of this.states) {
      if (Date.parse(entry.record.expiresAtUtc) < Date.parse(beforeUtc)) {
        this.states.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async saveCredential(
    accountId: string,
    material: OAuthCredentialMaterial,
    nowUtc: string,
  ): Promise<void> {
    this.credentials.set(accountId, {
      material,
      revokedAtUtc: null,
      updatedAtUtc: nowUtc,
    });
  }

  async loadCredential(
    accountId: string,
  ): Promise<OAuthCredentialMaterial | undefined> {
    const entry = this.credentials.get(accountId);
    if (!entry || entry.revokedAtUtc !== null) return undefined;
    return entry.material;
  }

  async credentialMetadata(
    accountId: string,
  ): Promise<CredentialMetadataRecord | undefined> {
    const entry = this.credentials.get(accountId);
    if (!entry) return undefined;
    return {
      accountId,
      scopes: entry.material.scopes,
      tokenType: entry.material.tokenType,
      accessTokenExpiresAtUtc: entry.material.accessTokenExpiresAtUtc,
      refreshTokenPresent: entry.material.refreshToken !== null,
      revoked: entry.revokedAtUtc !== null,
      updatedAtUtc: entry.updatedAtUtc,
    };
  }

  async revokeCredential(accountId: string, nowUtc: string): Promise<boolean> {
    const entry = this.credentials.get(accountId);
    if (!entry) return false;
    entry.revokedAtUtc = nowUtc;
    entry.updatedAtUtc = nowUtc;
    return true;
  }

  async reencryptCredential(): Promise<boolean> {
    return false;
  }
}

function account(id: string): SocialAccount {
  return {
    id,
    platform: 'youtube',
    externalChannelId: 'pending',
    displayName: 'Pending channel',
    status: 'authorization_required',
  };
}

function makeService(
  repository: OAuthRepository,
  provider: FakeOAuthProvider,
  now: () => Date,
): OAuthService {
  return new OAuthService({
    repository,
    provider,
    redirectUri: 'https://clipflow.example/youtube/oauth/callback',
    stateTtlMs: 10 * 60_000,
    accessTokenRefreshSkewMs: 60_000,
    now,
  });
}

describe('OAuthService with the fake provider', () => {
  it('runs start and callback, then exposes metadata without tokens', async () => {
    const repository = new InMemoryOAuthRepository();
    repository.seedAccount(account('account-1'));
    const provider = new FakeOAuthProvider();
    const service = makeService(repository, provider, () => new Date());

    const start = await service.startAuthorization({
      accountId: 'account-1',
      loginHint: 'owner@example.com',
    });
    const url = new URL(start.authorizationUrl);
    assert.equal(url.searchParams.get('state'), start.state);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const challenge = url.searchParams.get('code_challenge');
    assert.ok(challenge);
    assert.ok(challenge.length > 0);

    const metadata = await service.completeAuthorization({
      code: 'auth-code',
      state: start.state,
    });
    assert.equal(metadata.status, 'active');
    assert.deepEqual([...metadata.scopes], [...provider.scopes]);
    assert.equal(metadata.refreshTokenPresent, true);
    assert.equal(metadata.revoked, false);
    assert.equal('accessToken' in metadata, false);
    assert.equal('refreshToken' in metadata, false);

    const accessToken = await service.ensureAccessToken('account-1');
    assert.equal(accessToken, 'fake-access-1');
  });

  it('rejects an unknown state and a replayed state', async () => {
    const repository = new InMemoryOAuthRepository();
    repository.seedAccount(account('account-1'));
    const service = makeService(
      repository,
      new FakeOAuthProvider(),
      () => new Date(),
    );

    await assert.rejects(
      () => service.completeAuthorization({ code: 'c', state: 'unknown' }),
      (error: unknown) =>
        error instanceof OAuthError && error.code === 'OAUTH_INVALID_STATE',
    );

    const start = await service.startAuthorization({ accountId: 'account-1' });
    await service.completeAuthorization({ code: 'c', state: start.state });
    await assert.rejects(
      () => service.completeAuthorization({ code: 'c', state: start.state }),
      (error: unknown) =>
        error instanceof OAuthError && error.code === 'OAUTH_INVALID_STATE',
    );
  });

  it('refreshes an expired access token on demand', async () => {
    const repository = new InMemoryOAuthRepository();
    repository.seedAccount(account('account-1'));
    const provider = new FakeOAuthProvider({ accessTokenTtlSeconds: 3600 });
    let now = new Date('2026-12-29T10:00:00.000Z');
    const service = makeService(repository, provider, () => now);

    const start = await service.startAuthorization({ accountId: 'account-1' });
    await service.completeAuthorization({ code: 'c', state: start.state });
    assert.equal(await service.ensureAccessToken('account-1'), 'fake-access-1');

    now = new Date('2026-12-29T13:00:00.000Z');
    assert.equal(await service.ensureAccessToken('account-1'), 'fake-access-2');
    const metadata = await service.credentialMetadata('account-1');
    assert.equal(metadata.accessTokenExpiresAtUtc, '2026-12-29T14:00:00.000Z');
  });

  it('requires re-authorization when the refresh token is missing or expired', async () => {
    const repository = new InMemoryOAuthRepository();
    repository.seedAccount(account('account-1'));
    const provider = new FakeOAuthProvider({
      accessTokenTtlSeconds: 3600,
      includeRefreshToken: false,
    });
    let now = new Date('2026-12-29T10:00:00.000Z');
    const service = makeService(repository, provider, () => now);

    const start = await service.startAuthorization({ accountId: 'account-1' });
    const metadata = await service.completeAuthorization({
      code: 'c',
      state: start.state,
    });
    assert.equal(metadata.refreshTokenPresent, false);

    now = new Date('2026-12-29T13:00:00.000Z');
    await assert.rejects(
      () => service.ensureAccessToken('account-1'),
      (error: unknown) =>
        error instanceof OAuthError &&
        error.code === 'OAUTH_AUTHORIZATION_REQUIRED',
    );
  });

  it('revokes a grant and blocks upload until a new authorization', async () => {
    const repository = new InMemoryOAuthRepository();
    repository.seedAccount(account('account-1'));
    const provider = new FakeOAuthProvider();
    const service = makeService(repository, provider, () => new Date());

    const first = await service.startAuthorization({ accountId: 'account-1' });
    await service.completeAuthorization({ code: 'c', state: first.state });
    assert.equal(await service.ensureAccessToken('account-1'), 'fake-access-1');

    await service.revokeAuthorization('account-1');
    assert.equal(provider.isRevoked('fake-refresh-1'), true);
    const revoked = await service.credentialMetadata('account-1');
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.status, 'revoked');
    await assert.rejects(
      () => service.ensureAccessToken('account-1'),
      (error: unknown) =>
        error instanceof OAuthError &&
        error.code === 'OAUTH_AUTHORIZATION_REQUIRED',
    );

    const second = await service.startAuthorization({ accountId: 'account-1' });
    await service.completeAuthorization({ code: 'c2', state: second.state });
    assert.equal(await service.ensureAccessToken('account-1'), 'fake-access-2');
  });

  it('binds the PKCE challenge to the code verifier', async () => {
    const provider = new FakeOAuthProvider();
    await assert.rejects(
      () =>
        provider.exchangeCode({
          code: 'c',
          codeVerifier: 'a'.repeat(43),
          redirectUri: 'https://clipflow.example/youtube/oauth/callback',
        }),
      (error: unknown) =>
        error instanceof OAuthError && error.code === 'OAUTH_EXCHANGE_FAILED',
    );
  });
});
