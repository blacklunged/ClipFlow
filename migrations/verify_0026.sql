BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('verify-0026-work', 'operator-1', 'Upload session verification');

INSERT INTO artifacts
  (id, storage_key, size_bytes, sha256, kind, schema_version, media_type,
   validation_status)
VALUES
  ('verify-0026-video', '/private/verify-0026.mp4', 2048, repeat('e', 64),
   'video', 1, 'video/mp4', 'accepted');

INSERT INTO work_artifacts
  (id, work_id, artifact_id, role, origin, actor_id, filename, metadata)
VALUES
  ('verify-0026-link', 'verify-0026-work', 'verify-0026-video', 'video',
   'upload', 'operator-1', 'verify-0026.mp4', '{}'::jsonb);

INSERT INTO clip_versions
  (id, work_id, clip_id, revision, link_id, artifact_id, sha256, size_bytes,
   filename, actor_id, provenance, report_id, quality, snapshot_version,
   snapshot, input_fingerprint)
VALUES
  ('verify-0026-version', 'verify-0026-work', 'verify-0026-clip', 1,
   'verify-0026-link', 'verify-0026-video', repeat('e', 64), 2048,
   'verify-0026.mp4', 'operator-1',
   jsonb_build_object('kind', 'external'),
   'verify-0026-report',
   jsonb_build_object('passed', true, 'observed', '{}'::jsonb, 'findings', '[]'::jsonb),
   1,
   jsonb_build_object(
     'version', jsonb_build_object(
       'id', 'verify-0026-version',
       'workId', 'verify-0026-work',
       'clipId', 'verify-0026-clip',
       'revision', 1,
       'linkId', 'verify-0026-link',
       'artifactId', 'verify-0026-video',
       'sha256', repeat('e', 64),
       'sizeBytes', 2048,
       'filename', 'verify-0026.mp4',
       'profile', NULL
     ),
     'provenance', jsonb_build_object('kind', 'external'),
     'render', '{}'::jsonb,
     'inputs', '[]'::jsonb,
     'captions', 'null'::jsonb
   ),
   repeat('f', 64));

INSERT INTO social_accounts (id, platform, external_channel_id, display_name, status)
VALUES ('verify-0026-acc', 'youtube', 'UC_verify_0026', 'Channel', 'active');

INSERT INTO publications
  (id, account_id, clip_version_id, state, scheduled_at, timezone,
   privacy_status, self_declared_made_for_kids, contains_synthetic_media,
   title, created_by)
VALUES
  ('verify-0026-pub', 'verify-0026-acc', 'verify-0026-version', 'uploading',
   now() + interval '1 hour', 'Europe/Moscow', 'private', false, true,
   'Verify clip', 'operator-1');

INSERT INTO publication_attempts
  (id, publication_id, attempt_no, state, worker_id, lease_until)
VALUES
  ('verify-0026-att', 'verify-0026-pub', 1, 'started', 'worker-1',
   now() + interval '5 minutes');

INSERT INTO publication_attempts
  (id, publication_id, attempt_no, state, finished_at)
VALUES
  ('verify-0026-att-2', 'verify-0026-pub', 2, 'failed', now()),
  ('verify-0026-att-3', 'verify-0026-pub', 3, 'failed', now());

INSERT INTO publication_upload_sessions
  (attempt_id, publication_id, key_id, nonce, ciphertext, bytes_uploaded)
VALUES
  ('verify-0026-att', 'verify-0026-pub', 'v1',
   decode('000102030405060708090a0b', 'hex'),
   decode('00112233445566778899aabbccddeeff00112233', 'hex'), 1024);

-- A short nonce must be rejected.
DO $$
BEGIN
  BEGIN
    INSERT INTO publication_upload_sessions
      (attempt_id, publication_id, key_id, nonce, ciphertext, bytes_uploaded)
    VALUES
      ('verify-0026-att-2', 'verify-0026-pub', 'v1',
       decode('00010203', 'hex'),
       decode('00112233445566778899aabbccddeeff00112233', 'hex'), 0);
    RAISE EXCEPTION 'short nonce was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

-- A negative byte count must be rejected.
DO $$
BEGIN
  BEGIN
    INSERT INTO publication_upload_sessions
      (attempt_id, publication_id, key_id, nonce, ciphertext, bytes_uploaded)
    VALUES
      ('verify-0026-att-3', 'verify-0026-pub', 'v1',
       decode('000102030405060708090a0b', 'hex'),
       decode('00112233445566778899aabbccddeeff00112233', 'hex'), -1);
    RAISE EXCEPTION 'negative byte count was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

-- Deleting the attempt removes the session.
DELETE FROM publication_attempts WHERE id = 'verify-0026-att';
DO $$
BEGIN
  IF (SELECT count(*) FROM publication_upload_sessions
      WHERE attempt_id = 'verify-0026-att') <> 0 THEN
    RAISE EXCEPTION 'session was not removed with the attempt';
  END IF;
END $$;

ROLLBACK;
