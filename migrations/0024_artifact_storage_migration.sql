-- Pointer-swap log for the local to S3 artifact migration. A rollback moves the
-- reference back to the recorded key while the workflow keeps the local file and
-- the S3 object, so accepted bytes stay available in both stores.
CREATE TABLE artifact_storage_migrations (
  artifact_id text PRIMARY KEY
    REFERENCES artifacts(id) ON DELETE RESTRICT,
  from_backend text NOT NULL
    CHECK (from_backend IN ('local', 's3')),
  from_key text NOT NULL,
  from_version text,
  from_etag text,
  to_backend text NOT NULL
    CHECK (to_backend IN ('local', 's3')),
  to_key text NOT NULL,
  to_version text,
  to_etag text,
  migrated_at timestamptz NOT NULL DEFAULT now(),
  reverted_at timestamptz
);

-- Rollback scans only the rows that are still pointing at S3.
CREATE INDEX artifact_storage_migrations_active_idx
  ON artifact_storage_migrations (artifact_id)
  WHERE reverted_at IS NULL;
