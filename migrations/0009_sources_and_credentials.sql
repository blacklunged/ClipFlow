CREATE TABLE sources (
  id text PRIMARY KEY,
  work_id text NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
  actor_id text NOT NULL CHECK (length(actor_id) > 0),
  input_kind text NOT NULL CHECK (input_kind IN ('directFile', 'videoPage', 'taskPage', 'unknown')),
  provider text,
  adapter_version text,
  status text NOT NULL CHECK (status IN (
    'needs_manual_upload', 'queued', 'fetching', 'validating',
    'accepted', 'failed', 'expired'
  )),
  role text NOT NULL CHECK (role IN ('video', 'audio', 'image')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  url_fingerprint char(64) NOT NULL CHECK (url_fingerprint ~ '^[a-f0-9]{64}$'),
  host text NOT NULL CHECK (length(host) > 0 AND host !~ '[[:cntrl:]]'),
  filename text CHECK (filename IS NULL OR (length(filename) > 0 AND length(filename) <= 255)),
  request_key text CHECK (request_key IS NULL OR length(request_key) > 0),
  request_fingerprint char(64) NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  credential_expires_at timestamptz,
  artifact_id text REFERENCES artifacts(id) ON DELETE RESTRICT,
  failure_code text CHECK (failure_code IS NULL OR length(failure_code) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((provider IS NULL) = (adapter_version IS NULL)),
  CHECK ((status = 'accepted') = (artifact_id IS NOT NULL))
);

CREATE UNIQUE INDEX sources_request_unique
  ON sources (work_id, actor_id, request_key)
  WHERE request_key IS NOT NULL;

CREATE INDEX sources_work_created_idx
  ON sources (work_id, created_at, id);

CREATE TABLE source_url_credentials (
  id text PRIMARY KEY,
  source_id text NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  source_revision integer NOT NULL CHECK (source_revision > 0),
  key_id text NOT NULL CHECK (length(key_id) > 0),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) > 16),
  url_fingerprint char(64) NOT NULL CHECK (url_fingerprint ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, source_revision)
);

CREATE INDEX source_url_credentials_source_idx
  ON source_url_credentials (source_id, source_revision DESC);
