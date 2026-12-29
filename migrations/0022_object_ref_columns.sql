-- Durable object identity for accepted bytes. storage_key keeps its meaning as
-- the opaque object key, while backend, version and ETag pin the exact bytes so a
-- local disk can be lost without breaking history.
ALTER TABLE artifacts
  ADD COLUMN storage_backend text NOT NULL DEFAULT 'local'
    CHECK (storage_backend IN ('local', 's3'));

ALTER TABLE artifacts
  ADD COLUMN storage_version text;

ALTER TABLE artifacts
  ADD COLUMN storage_etag text;

CREATE INDEX artifacts_storage_backend_idx ON artifacts (storage_backend);
