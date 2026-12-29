-- B05.04: resumable upload sessions for the YouTube upload adapter. The session
-- URI is a temporary secret; it is stored only as AES-GCM ciphertext bound to
-- the attempt row. No public object URL is ever persisted here.

CREATE TABLE publication_upload_sessions (
  attempt_id text PRIMARY KEY REFERENCES publication_attempts (id) ON DELETE CASCADE,
  publication_id text NOT NULL REFERENCES publications (id) ON DELETE CASCADE,
  key_id text NOT NULL,
  nonce bytea NOT NULL,
  ciphertext bytea NOT NULL,
  bytes_uploaded bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT publication_upload_sessions_key_valid CHECK (
    char_length(key_id) BETWEEN 1 AND 64 AND key_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publication_upload_sessions_nonce_valid CHECK (
    octet_length(nonce) = 12
  ),
  CONSTRAINT publication_upload_sessions_ciphertext_valid CHECK (
    octet_length(ciphertext) > 16
  ),
  CONSTRAINT publication_upload_sessions_bytes_valid CHECK (
    bytes_uploaded >= 0 AND bytes_uploaded <= 281474976710656
  )
);

CREATE INDEX publication_upload_sessions_publication_idx
  ON publication_upload_sessions (publication_id);
