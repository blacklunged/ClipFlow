import type { Sql } from 'postgres';
import {
  OAuthError,
  type OAuthCredentialMaterial,
  type SocialAccount,
  type SocialAccountStatus,
} from '../../modules/publications/oauth.js';
import type {
  AuthorizationStateRecord,
  ConfirmChannelInput,
  ConsumedAuthorizationState,
  CredentialMetadataRecord,
  OAuthCredentialCipher,
  OAuthRepository,
} from '../../modules/publications/oauth-repository.js';

type AccountRow = {
  id: string;
  platform: string;
  external_channel_id: string;
  display_name: string;
  status: string;
};

type StateRow = {
  account_id: string;
  key_id: string;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  scopes: unknown;
  redirect_uri: string;
};

type CredentialRow = {
  key_id: string;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  scopes: unknown;
  token_type: string;
  access_token_expires_at: Date | string;
  refresh_token_present: boolean;
};

type MetadataRow = {
  scopes: unknown;
  token_type: string;
  access_token_expires_at: Date | string;
  refresh_token_present: boolean;
  revoked_at: Date | string | null;
  updated_at: Date | string;
};

function iso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function scopesFrom(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'scopes');
  const scopes: string[] = [];
  for (const scope of value) {
    if (typeof scope !== 'string')
      throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'scopes');
    scopes.push(scope);
  }
  return scopes;
}

function parseCredentialPayload(plaintext: string): {
  accessToken: string;
  refreshToken: string | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'payload');
  }
  if (parsed === null || typeof parsed !== 'object')
    throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'payload');
  const record = parsed as Record<string, unknown>;
  const { accessToken, refreshToken } = record;
  if (typeof accessToken !== 'string' || accessToken.length === 0)
    throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'accessToken');
  if (refreshToken !== null && typeof refreshToken !== 'string')
    throw new OAuthError('OAUTH_CREDENTIAL_INVALID', 'refreshToken');
  return { accessToken, refreshToken: refreshToken ?? null };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

export class SqlOAuthRepository implements OAuthRepository {
  constructor(
    private readonly sql: Sql,
    private readonly cipher: OAuthCredentialCipher,
  ) {}

  async getAccount(accountId: string): Promise<SocialAccount | undefined> {
    const rows = await this.sql<AccountRow[]>`
      select id, platform, external_channel_id, display_name, status
      from social_accounts
      where id = ${accountId}`;
    const row = rows[0];
    if (!row) return undefined;
    if (row.platform !== 'youtube')
      throw new OAuthError('OAUTH_ACCOUNT_CONFLICT', row.platform);
    return {
      id: row.id,
      platform: 'youtube',
      externalChannelId: row.external_channel_id,
      displayName: row.display_name,
      status: row.status as SocialAccountStatus,
    };
  }

  async setAccountStatus(
    accountId: string,
    status: SocialAccountStatus,
    nowUtc: string,
  ): Promise<void> {
    await this.sql`
      update social_accounts
      set status = ${status}, updated_at = ${nowUtc}
      where id = ${accountId}`;
  }

  async confirmAccountChannel(input: ConfirmChannelInput): Promise<void> {
    try {
      const rows = await this.sql`
        update social_accounts
        set external_channel_id = ${input.channelId},
            display_name = ${input.displayName},
            updated_at = ${input.nowUtc}
        where id = ${input.accountId}
        returning id`;
      if (rows.length === 0)
        throw new OAuthError('OAUTH_ACCOUNT_NOT_FOUND', input.accountId);
    } catch (error) {
      if (error instanceof OAuthError) throw error;
      if (isUniqueViolation(error))
        throw new OAuthError('OAUTH_ACCOUNT_CONFLICT', input.channelId);
      throw error;
    }
  }

  async saveAuthorizationState(
    record: AuthorizationStateRecord,
  ): Promise<void> {
    const material = this.cipher.encrypt({
      purpose: 'authorization_state',
      recordId: record.stateHash,
      plaintext: record.codeVerifier,
    });
    await this.sql`
      insert into oauth_authorization_states
        (state_hash, account_id, key_id, nonce, ciphertext, scopes,
         redirect_uri, created_at, expires_at)
      values
        (${record.stateHash}, ${record.accountId}, ${material.keyId},
         ${Buffer.from(material.nonce)}, ${Buffer.from(material.ciphertext)},
         ${this.sql.json(record.scopes as string[])}, ${record.redirectUri},
         ${record.createdAtUtc}, ${record.expiresAtUtc})`;
  }

  async consumeAuthorizationState(
    stateHash: string,
    nowUtc: string,
  ): Promise<ConsumedAuthorizationState | undefined> {
    const rows = await this.sql<StateRow[]>`
      update oauth_authorization_states
      set consumed_at = ${nowUtc}
      where state_hash = ${stateHash}
        and consumed_at is null
        and expires_at > ${nowUtc}
      returning account_id, key_id, nonce, ciphertext, scopes, redirect_uri`;
    const row = rows[0];
    if (!row) return undefined;
    const codeVerifier = this.cipher.decrypt({
      purpose: 'authorization_state',
      recordId: stateHash,
      keyId: row.key_id,
      nonce: new Uint8Array(row.nonce),
      ciphertext: new Uint8Array(row.ciphertext),
    });
    return {
      accountId: row.account_id,
      codeVerifier,
      scopes: scopesFrom(row.scopes),
      redirectUri: row.redirect_uri,
    };
  }

  async deleteExpiredAuthorizationStates(beforeUtc: string): Promise<number> {
    const rows = await this.sql`
      delete from oauth_authorization_states
      where expires_at < ${beforeUtc}
      returning state_hash`;
    return rows.length;
  }

  async saveCredential(
    accountId: string,
    material: OAuthCredentialMaterial,
    nowUtc: string,
  ): Promise<void> {
    const plaintext = JSON.stringify({
      accessToken: material.accessToken,
      refreshToken: material.refreshToken,
    });
    const encrypted = this.cipher.encrypt({
      purpose: 'credential',
      recordId: accountId,
      plaintext,
    });
    // Re-authorization replaces any prior grant, including a revoked one. The
    // no-reactivation trigger only guards plain updates, not a fresh insert.
    await this.sql.begin(async (tx) => {
      await tx`delete from oauth_credentials where account_id = ${accountId}`;
      await tx`
        insert into oauth_credentials
          (account_id, key_id, nonce, ciphertext, scopes, token_type,
           access_token_expires_at, refresh_token_present, updated_at)
        values
          (${accountId}, ${encrypted.keyId}, ${Buffer.from(encrypted.nonce)},
           ${Buffer.from(encrypted.ciphertext)},
           ${tx.json(material.scopes as string[])}, ${material.tokenType},
           ${material.accessTokenExpiresAtUtc},
           ${material.refreshToken !== null}, ${nowUtc})`;
    });
  }

  async loadCredential(
    accountId: string,
  ): Promise<OAuthCredentialMaterial | undefined> {
    const rows = await this.sql<CredentialRow[]>`
      select key_id, nonce, ciphertext, scopes, token_type,
             access_token_expires_at, refresh_token_present
      from oauth_credentials
      where account_id = ${accountId} and revoked_at is null`;
    const row = rows[0];
    if (!row) return undefined;
    const plaintext = this.cipher.decrypt({
      purpose: 'credential',
      recordId: accountId,
      keyId: row.key_id,
      nonce: new Uint8Array(row.nonce),
      ciphertext: new Uint8Array(row.ciphertext),
    });
    const payload = parseCredentialPayload(plaintext);
    return {
      accessToken: payload.accessToken,
      refreshToken: payload.refreshToken,
      tokenType: row.token_type,
      accessTokenExpiresAtUtc: iso(row.access_token_expires_at),
      scopes: scopesFrom(row.scopes),
    };
  }

  async credentialMetadata(
    accountId: string,
  ): Promise<CredentialMetadataRecord | undefined> {
    const rows = await this.sql<MetadataRow[]>`
      select scopes, token_type, access_token_expires_at, refresh_token_present,
             revoked_at, updated_at
      from oauth_credentials
      where account_id = ${accountId}`;
    const row = rows[0];
    if (!row) return undefined;
    return {
      accountId,
      scopes: scopesFrom(row.scopes),
      tokenType: row.token_type,
      accessTokenExpiresAtUtc: iso(row.access_token_expires_at),
      refreshTokenPresent: row.refresh_token_present,
      revoked: row.revoked_at !== null,
      updatedAtUtc: iso(row.updated_at),
    };
  }

  async revokeCredential(accountId: string, nowUtc: string): Promise<boolean> {
    const rows = await this.sql`
      update oauth_credentials
      set revoked_at = ${nowUtc}, updated_at = ${nowUtc}
      where account_id = ${accountId} and revoked_at is null
      returning account_id`;
    return rows.length > 0;
  }

  async reencryptCredential(
    accountId: string,
    nowUtc: string,
  ): Promise<boolean> {
    const rows = await this.sql<CredentialRow[]>`
      select key_id, nonce, ciphertext, scopes, token_type,
             access_token_expires_at, refresh_token_present
      from oauth_credentials
      where account_id = ${accountId}`;
    const row = rows[0];
    if (!row) return false;
    const plaintext = this.cipher.decrypt({
      purpose: 'credential',
      recordId: accountId,
      keyId: row.key_id,
      nonce: new Uint8Array(row.nonce),
      ciphertext: new Uint8Array(row.ciphertext),
    });
    const encrypted = this.cipher.encrypt({
      purpose: 'credential',
      recordId: accountId,
      plaintext,
    });
    await this.sql`
      update oauth_credentials
      set key_id = ${encrypted.keyId}, nonce = ${Buffer.from(encrypted.nonce)},
          ciphertext = ${Buffer.from(encrypted.ciphertext)}, updated_at = ${nowUtc}
      where account_id = ${accountId}`;
    return true;
  }
}
