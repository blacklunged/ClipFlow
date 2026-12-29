import type {
  OAuthCredentialMaterial,
  SocialAccount,
  SocialAccountStatus,
} from './oauth.js';

export interface AuthorizationStateRecord {
  readonly stateHash: string;
  readonly accountId: string;
  // The verifier is a secret; the repository encrypts it before persisting.
  readonly codeVerifier: string;
  readonly scopes: readonly string[];
  readonly redirectUri: string;
  readonly createdAtUtc: string;
  readonly expiresAtUtc: string;
}

export interface ConsumedAuthorizationState {
  readonly accountId: string;
  readonly codeVerifier: string;
  readonly scopes: readonly string[];
  readonly redirectUri: string;
}

// Credential metadata that is safe to expose without decrypting a secret.
export interface CredentialMetadataRecord {
  readonly accountId: string;
  readonly scopes: readonly string[];
  readonly tokenType: string;
  readonly accessTokenExpiresAtUtc: string;
  readonly refreshTokenPresent: boolean;
  readonly revoked: boolean;
  readonly updatedAtUtc: string;
}

export interface ConfirmChannelInput {
  readonly accountId: string;
  readonly channelId: string;
  readonly displayName: string;
  readonly nowUtc: string;
}

export interface OAuthRepository {
  getAccount(accountId: string): Promise<SocialAccount | undefined>;
  setAccountStatus(
    accountId: string,
    status: SocialAccountStatus,
    nowUtc: string,
  ): Promise<void>;
  confirmAccountChannel(input: ConfirmChannelInput): Promise<void>;
  saveAuthorizationState(record: AuthorizationStateRecord): Promise<void>;
  consumeAuthorizationState(
    stateHash: string,
    nowUtc: string,
  ): Promise<ConsumedAuthorizationState | undefined>;
  deleteExpiredAuthorizationStates(beforeUtc: string): Promise<number>;
  saveCredential(
    accountId: string,
    material: OAuthCredentialMaterial,
    nowUtc: string,
  ): Promise<void>;
  loadCredential(
    accountId: string,
  ): Promise<OAuthCredentialMaterial | undefined>;
  credentialMetadata(
    accountId: string,
  ): Promise<CredentialMetadataRecord | undefined>;
  revokeCredential(accountId: string, nowUtc: string): Promise<boolean>;
  // Re-encrypts a credential under the current key without a new authorization.
  reencryptCredential(accountId: string, nowUtc: string): Promise<boolean>;
}

// Boundary between the repository and the AES-GCM codec. The repository owns
// the mapping of plaintext secrets to per-row key id, nonce and ciphertext.
export type CipherPurpose =
  'authorization_state' | 'credential' | 'upload_session';

export interface OAuthCredentialCipher {
  encrypt(input: {
    readonly purpose: CipherPurpose;
    readonly recordId: string;
    readonly plaintext: string;
  }): OAuthCiphertext;
  decrypt(input: {
    readonly purpose: CipherPurpose;
    readonly recordId: string;
    readonly keyId: string;
    readonly nonce: Uint8Array;
    readonly ciphertext: Uint8Array;
  }): string;
}

export interface OAuthCiphertext {
  readonly keyId: string;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}
