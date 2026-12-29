BEGIN;

INSERT INTO artifacts
  (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
VALUES
  ('object-ref-default-verify', 'video', 1, 'objects/default.bin',
   repeat('c', 64), 64, 'application/octet-stream', 'accepted');

DO $$
DECLARE
  backend text;
  version text;
  etag text;
BEGIN
  SELECT storage_backend, storage_version, storage_etag
    INTO backend, version, etag
    FROM artifacts WHERE id = 'object-ref-default-verify';
  IF backend <> 'local' OR version IS NOT NULL OR etag IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected object ref defaults: % / % / %', backend, version, etag;
  END IF;
END $$;

UPDATE artifacts
  SET storage_backend = 's3', storage_version = 'v1', storage_etag = '"etag"'
  WHERE id = 'object-ref-default-verify';

DO $$
BEGIN
  BEGIN
    UPDATE artifacts SET storage_backend = 'ftp'
      WHERE id = 'object-ref-default-verify';
    RAISE EXCEPTION 'Unknown object backend was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
