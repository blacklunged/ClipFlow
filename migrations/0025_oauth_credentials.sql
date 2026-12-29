-- B05.03: OAuth authorization states and encrypted per-channel credentials.
-- Raw OAuth state, PKCE code verifier, access token and refresh token are never
-- stored in plaintext. Only the SHA-256 of the state and AES-GCM ciphertext are
-- persisted. Scope metadata and access-token expiry stay readable for operator
-- views without decrypting any secret.

CREATE TABLE oauth_authorization_states (
  state_hash char(64) PRIMARY KEY,
  account_id text NOT NULL REFERENCES social_accounts (id) ON DELETE CASCADE,
  key_id text NOT NULL,
  nonce bytea NOT NULL,
  ciphertext bytea NOT NULL,
  scopes jsonb NOT NULL,
  redirect_uri text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CONSTRAINT oauth_authorization_states_hash_valid CHECK (
    state_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT oauth_authorization_states_key_valid CHECK (
    char_length(key_id) BETWEEN 1 AND 64 AND key_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT oauth_authorization_states_nonce_valid CHECK (
    octet_length(nonce) = 12
  ),
  CONSTRAINT oauth_authorization_states_ciphertext_valid CHECK (
    octet_length(ciphertext) > 16
  ),
  CONSTRAINT oauth_authorization_states_scopes_array CHECK (
    jsonb_typeof(scopes) = 'array' AND jsonb_array_length(scopes) > 0
  ),
  CONSTRAINT oauth_authorization_states_redirect_valid CHECK (
    char_length(redirect_uri) BETWEEN 1 AND 2048 AND
    redirect_uri !~ '[[:cntrl:]]'
  ),
  CONSTRAINT oauth_authorization_states_expiry_valid CHECK (
    expires_at > created_at
  )
);

CREATE INDEX oauth_authorization_states_account_idx
  ON oauth_authorization_states (account_id, created_at DESC);

CREATE INDEX oauth_authorization_states_expiry_idx
  ON oauth_authorization_states (expires_at)
  WHERE consumed_at IS NULL;

CREATE TABLE oauth_credentials (
  account_id text PRIMARY KEY REFERENCES social_accounts (id) ON DELETE CASCADE,
  key_id text NOT NULL,
  nonce bytea NOT NULL,
  ciphertext bytea NOT NULL,
  scopes jsonb NOT NULL,
  token_type text NOT NULL,
  access_token_expires_at timestamptz NOT NULL,
  refresh_token_present boolean NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT oauth_credentials_key_valid CHECK (
    char_length(key_id) BETWEEN 1 AND 64 AND key_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT oauth_credentials_nonce_valid CHECK (octet_length(nonce) = 12),
  CONSTRAINT oauth_credentials_ciphertext_valid CHECK (
    octet_length(ciphertext) > 16
  ),
  CONSTRAINT oauth_credentials_scopes_array CHECK (
    jsonb_typeof(scopes) = 'array' AND jsonb_array_length(scopes) > 0
  ),
  CONSTRAINT oauth_credentials_token_type_valid CHECK (
    char_length(token_type) BETWEEN 1 AND 64 AND token_type !~ '[[:cntrl:]]'
  ),
  CONSTRAINT oauth_credentials_refresh_present CHECK (
    refresh_token_present OR revoked_at IS NOT NULL
  )
);

-- Encrypted credentials can be re-encrypted on key rotation, but a revoked
-- grant is terminal: it cannot become usable again without a new authorization.
CREATE FUNCTION reject_revoked_credential_reactivation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'revoked OAuth credential cannot be reactivated';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER oauth_credentials_no_reactivation
BEFORE UPDATE ON oauth_credentials
FOR EACH ROW EXECUTE FUNCTION reject_revoked_credential_reactivation();
