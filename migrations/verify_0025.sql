BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('verify-0025-work', 'operator-1', 'OAuth verification');

INSERT INTO social_accounts (id, platform, external_channel_id, display_name, status)
VALUES ('verify-oauth-acc', 'youtube', 'UC_verify_oauth', 'OAuth channel', 'authorization_required');

INSERT INTO oauth_authorization_states
  (state_hash, account_id, key_id, nonce, ciphertext, scopes, redirect_uri,
   expires_at)
VALUES
  (repeat('a', 64), 'verify-oauth-acc', 'v1',
   decode('000102030405060708090a0b', 'hex'),
   decode('00112233445566778899aabbccddeeff00112233', 'hex'),
   '["https://www.googleapis.com/auth/youtube.upload"]'::jsonb,
   'https://clipflow.example/youtube/oauth/callback',
   now() + interval '10 minutes');

-- The raw state is never stored: only a 64-character hex hash.
DO $$
BEGIN
  IF (SELECT count(*) FROM oauth_authorization_states WHERE state_hash !~ '^[a-f0-9]{64}$') <> 0 THEN
    RAISE EXCEPTION 'authorization state hash format was not enforced';
  END IF;
END $$;

-- An empty scope list is rejected.
DO $$
BEGIN
  BEGIN
    INSERT INTO oauth_authorization_states
      (state_hash, account_id, key_id, nonce, ciphertext, scopes, redirect_uri,
       expires_at)
    VALUES
      (repeat('b', 64), 'verify-oauth-acc', 'v1',
       decode('000102030405060708090a0b', 'hex'),
       decode('00112233445566778899aabbccddeeff00112233', 'hex'),
       '[]'::jsonb, 'https://clipflow.example/youtube/oauth/callback',
       now() + interval '10 minutes');
    RAISE EXCEPTION 'empty scope list was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

-- A nonce must be exactly 12 bytes.
DO $$
BEGIN
  BEGIN
    INSERT INTO oauth_authorization_states
      (state_hash, account_id, key_id, nonce, ciphertext, scopes, redirect_uri,
       expires_at)
    VALUES
      (repeat('c', 64), 'verify-oauth-acc', 'v1',
       decode('00010203', 'hex'),
       decode('00112233445566778899aabbccddeeff00112233', 'hex'),
       '["scope"]'::jsonb, 'https://clipflow.example/youtube/oauth/callback',
       now() + interval '10 minutes');
    RAISE EXCEPTION 'short nonce was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

-- State consumption is single use.
UPDATE oauth_authorization_states
SET consumed_at = now()
WHERE state_hash = repeat('a', 64)
  AND consumed_at IS NULL
  AND expires_at > now();

DO $$
DECLARE
  reclaimed integer;
BEGIN
  UPDATE oauth_authorization_states
  SET consumed_at = now()
  WHERE state_hash = repeat('a', 64)
    AND consumed_at IS NULL
    AND expires_at > now();
  GET DIAGNOSTICS reclaimed = ROW_COUNT;
  IF reclaimed <> 0 THEN
    RAISE EXCEPTION 'a consumed authorization state was consumed twice';
  END IF;
END $$;

-- An expired state cannot be consumed.
INSERT INTO oauth_authorization_states
  (state_hash, account_id, key_id, nonce, ciphertext, scopes, redirect_uri,
   created_at, expires_at)
VALUES
  (repeat('d', 64), 'verify-oauth-acc', 'v1',
   decode('000102030405060708090a0b', 'hex'),
   decode('00112233445566778899aabbccddeeff00112233', 'hex'),
   '["scope"]'::jsonb, 'https://clipflow.example/youtube/oauth/callback',
   now() - interval '1 hour', now() - interval '1 minute');

DO $$
DECLARE
  reclaimed integer;
BEGIN
  UPDATE oauth_authorization_states
  SET consumed_at = now()
  WHERE state_hash = repeat('d', 64)
    AND consumed_at IS NULL
    AND expires_at > now();
  GET DIAGNOSTICS reclaimed = ROW_COUNT;
  IF reclaimed <> 0 THEN
    RAISE EXCEPTION 'an expired authorization state was consumed';
  END IF;
END $$;

-- A stored credential keeps scope and expiry readable without a token, and the
-- secret payload lives only as ciphertext.
INSERT INTO oauth_credentials
  (account_id, key_id, nonce, ciphertext, scopes, token_type,
   access_token_expires_at, refresh_token_present)
VALUES
  ('verify-oauth-acc', 'v1',
   decode('000102030405060708090a0b', 'hex'),
   decode('00112233445566778899aabbccddeeff00112233', 'hex'),
   '["https://www.googleapis.com/auth/youtube.upload"]'::jsonb,
   'Bearer', now() + interval '1 hour', true);

DO $$
BEGIN
  IF (SELECT length(ciphertext) FROM oauth_credentials
      WHERE account_id = 'verify-oauth-acc') <> 20 THEN
    RAISE EXCEPTION 'credential ciphertext length changed';
  END IF;
  IF (SELECT token_type FROM oauth_credentials
      WHERE account_id = 'verify-oauth-acc') <> 'Bearer' THEN
    RAISE EXCEPTION 'token type metadata missing';
  END IF;
END $$;

INSERT INTO social_accounts (id, platform, external_channel_id, display_name, status)
VALUES ('verify-oauth-acc-2', 'youtube', 'UC_verify_oauth_2', 'OAuth channel 2', 'authorization_required');

-- A credential without a refresh token must already be revoked.
DO $$
BEGIN
  BEGIN
    INSERT INTO oauth_credentials
      (account_id, key_id, nonce, ciphertext, scopes, token_type,
       access_token_expires_at, refresh_token_present)
    VALUES
      ('verify-oauth-acc-2', 'v1',
       decode('000102030405060708090a0b', 'hex'),
       decode('00112233445566778899aabbccddeeff00112233', 'hex'),
       '["scope"]'::jsonb, 'Bearer', now() + interval '1 hour', false);
    RAISE EXCEPTION 'non-refresh credential without revocation was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

-- A revoked credential may omit the refresh token.
INSERT INTO oauth_credentials
  (account_id, key_id, nonce, ciphertext, scopes, token_type,
   access_token_expires_at, refresh_token_present, revoked_at)
VALUES
  ('verify-oauth-acc-2', 'v1',
   decode('000102030405060708090a0b', 'hex'),
   decode('00112233445566778899aabbccddeeff00112233', 'hex'),
   '["scope"]'::jsonb, 'Bearer', now() + interval '1 hour', false, now());

-- A revoked credential cannot be reactivated in place.
UPDATE oauth_credentials SET revoked_at = now()
WHERE account_id = 'verify-oauth-acc';

DO $$
DECLARE
  caught boolean := false;
BEGIN
  BEGIN
    UPDATE oauth_credentials
    SET revoked_at = NULL, updated_at = now()
    WHERE account_id = 'verify-oauth-acc';
  EXCEPTION WHEN raise_exception THEN
    caught := true;
  END;
  IF NOT caught THEN
    RAISE EXCEPTION 'revoked credential was reactivated';
  END IF;
END $$;

ROLLBACK;
