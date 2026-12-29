BEGIN;

INSERT INTO artifacts
  (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
VALUES
  ('migration-audit-verify', 'video', 1, '/local/migration-verify.bin',
   repeat('d', 64), 32, 'application/octet-stream', 'accepted');

INSERT INTO artifact_storage_migrations
  (artifact_id, from_backend, from_key, to_backend, to_key, to_version, to_etag)
VALUES
  ('migration-audit-verify', 'local', '/local/migration-verify.bin',
   's3', 'artifacts/migration-audit-verify', 'v1', '"etag"');

DO $$
DECLARE
  active integer;
BEGIN
  SELECT count(*) INTO active
    FROM artifact_storage_migrations
    WHERE artifact_id = 'migration-audit-verify' AND reverted_at IS NULL;
  IF active <> 1 THEN
    RAISE EXCEPTION 'Migration audit row was not active: %', active;
  END IF;
END $$;

DO $$
BEGIN
  BEGIN
    UPDATE artifact_storage_migrations SET to_backend = 'ftp'
      WHERE artifact_id = 'migration-audit-verify';
    RAISE EXCEPTION 'Unknown migration backend was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
