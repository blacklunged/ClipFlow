import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { FakeOAuthProvider } from '../modules/publications/fake-oauth-provider.js';
import { AesGcmOAuthCredentialCipher } from '../infrastructure/storage/oauth-credential-codec.js';
import { SqlOAuthRepository } from '../infrastructure/storage/sql-oauth-repository.js';
import { OAuthError } from '../modules/publications/oauth.js';
import { OAuthService } from '../modules/publications/oauth-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const keyV1 = Buffer.alloc(32, 0x33);
const keyV2 = Buffer.alloc(32, 0x44);

describe('SqlOAuthRepository', { skip: !databaseUrl }, () => {
  it('stores encrypted credentials and rotates the key without a new authorization', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const db = postgres(databaseUrl);
    const accountId = `oauth-it-${randomUUID()}`;
    let now = new Date('2026-12-29T10:00:00.000Z');
    const clock = () => now;
    try {
      await db`
        insert into social_accounts
          (id, platform, external_channel_id, display_name, status)
        values
          (${accountId}, 'youtube', ${`pending-${accountId}`}, 'Integration channel',
           'authorization_required')`;

      const codecV1 = new AesGcmOAuthCredentialCipher({
        keys: { v1: keyV1 },
        currentKeyId: 'v1',
      });
      const repository = new SqlOAuthRepository(db, codecV1);
      const provider = new FakeOAuthProvider({ accessTokenTtlSeconds: 3600 });
      const service = new OAuthService({
        repository,
        provider,
        redirectUri: 'https://clipflow.example/youtube/oauth/callback',
        stateTtlMs: 10 * 60_000,
        accessTokenRefreshSkewMs: 60_000,
        now: clock,
      });

      const start = await service.startAuthorization({ accountId });
      // The raw state is never persisted; only its hash is.
      const rawStateRows = await db`
        select count(*)::int as count
        from oauth_authorization_states
        where state_hash = ${start.state}`;
      assert.equal(rawStateRows[0]?.count, 0);

      const metadata = await service.completeAuthorization({
        code: 'integration-code',
        state: start.state,
      });
      assert.equal(metadata.status, 'active');
      assert.equal(metadata.refreshTokenPresent, true);

      // The access token must not appear as plaintext anywhere in the row.
      const credentialRows = await db<{ blob: string }[]>`
        select (key_id || nonce::text || ciphertext::text) as blob
        from oauth_credentials
        where account_id = ${accountId}`;
      assert.equal(credentialRows.length, 1);
      assert.equal(credentialRows[0].blob.includes('fake-access-1'), false);

      assert.equal(await service.ensureAccessToken(accountId), 'fake-access-1');

      // Key rotation: re-encrypt under v2, keep read access across keys.
      const codecV2 = new AesGcmOAuthCredentialCipher({
        keys: { v1: keyV1, v2: keyV2 },
        currentKeyId: 'v2',
      });
      const rotated = new SqlOAuthRepository(db, codecV2);
      assert.equal(
        await rotated.reencryptCredential(accountId, now.toISOString()),
        true,
      );
      const keyRows = await db<{ key_id: string }[]>`
        select key_id from oauth_credentials where account_id = ${accountId}`;
      assert.equal(keyRows[0]?.key_id, 'v2');
      assert.equal(
        await rotated.loadCredential(accountId).then((m) => m?.accessToken),
        'fake-access-1',
      );

      // Expired access token refreshes on demand against the same credential.
      now = new Date('2026-12-29T13:00:00.000Z');
      const rotatedService = new OAuthService({
        repository: rotated,
        provider,
        redirectUri: 'https://clipflow.example/youtube/oauth/callback',
        stateTtlMs: 10 * 60_000,
        accessTokenRefreshSkewMs: 60_000,
        now: clock,
      });
      assert.equal(
        await rotatedService.ensureAccessToken(accountId),
        'fake-access-2',
      );

      // Revocation blocks the upload path until a new authorization.
      await rotatedService.revokeAuthorization(accountId);
      await assert.rejects(
        () => rotatedService.ensureAccessToken(accountId),
        (error: unknown) =>
          error instanceof OAuthError &&
          error.code === 'OAUTH_AUTHORIZATION_REQUIRED',
      );
    } finally {
      await db`delete from social_accounts where id = ${accountId}`;
      await db.end();
    }
  });
});
