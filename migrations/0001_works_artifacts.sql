CREATE TABLE works (
  id text PRIMARY KEY,
  owner_id text NOT NULL,
  title text NOT NULL CHECK (length(title) > 0),
  current_revision integer NOT NULL DEFAULT 1 CHECK (current_revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX works_owner_updated_idx ON works (owner_id, updated_at DESC, id);

CREATE TABLE work_revisions (
  work_id text NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
  revision integer NOT NULL CHECK (revision > 0),
  title text NOT NULL CHECK (length(title) > 0),
  actor_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (work_id, revision)
);

CREATE TABLE artifacts (
  id text PRIMARY KEY,
  kind text NOT NULL,
  schema_version integer NOT NULL CHECK (schema_version > 0),
  storage_key text NOT NULL UNIQUE,
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  media_type text NOT NULL,
  validation_status text NOT NULL CHECK (validation_status IN ('candidate', 'accepted', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX artifacts_checksum_size_idx ON artifacts (sha256, size_bytes);
