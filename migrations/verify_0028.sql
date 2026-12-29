BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('verify-0028-work', 'operator-1', 'Scheduler verification');

INSERT INTO artifacts
  (id, storage_key, size_bytes, sha256, kind, schema_version, media_type,
   validation_status)
VALUES
  ('verify-0028-video', '/private/verify-0028.mp4', 2048, repeat('1', 64),
   'video', 1, 'video/mp4', 'accepted');

INSERT INTO work_artifacts
  (id, work_id, artifact_id, role, origin, actor_id, filename, metadata)
VALUES
  ('verify-0028-link', 'verify-0028-work', 'verify-0028-video', 'video',
   'upload', 'operator-1', 'verify-0028.mp4', '{}'::jsonb);

INSERT INTO clip_versions
  (id, work_id, clip_id, revision, link_id, artifact_id, sha256, size_bytes,
   filename, actor_id, provenance, report_id, quality, snapshot_version,
   snapshot, input_fingerprint)
VALUES
  ('verify-0028-version', 'verify-0028-work', 'verify-0028-clip', 1,
   'verify-0028-link', 'verify-0028-video', repeat('1', 64), 2048,
   'verify-0028.mp4', 'operator-1',
   jsonb_build_object('kind', 'external'),
   'verify-0028-report',
   jsonb_build_object('passed', true, 'observed', '{}'::jsonb, 'findings', '[]'::jsonb),
   1,
   jsonb_build_object(
     'version', jsonb_build_object(
       'id', 'verify-0028-version',
       'workId', 'verify-0028-work',
       'clipId', 'verify-0028-clip',
       'revision', 1,
       'linkId', 'verify-0028-link',
       'artifactId', 'verify-0028-video',
       'sha256', repeat('1', 64),
       'sizeBytes', 2048,
       'filename', 'verify-0028.mp4',
       'profile', NULL
     ),
     'provenance', jsonb_build_object('kind', 'external'),
     'render', '{}'::jsonb,
     'inputs', '[]'::jsonb,
     'captions', 'null'::jsonb
   ),
   repeat('2', 64));

INSERT INTO social_accounts (id, platform, external_channel_id, display_name, status)
VALUES ('verify-0028-acc', 'youtube', 'UC_verify_0028', 'Channel', 'active');

INSERT INTO publications
  (id, account_id, clip_version_id, state, scheduled_at, timezone,
   privacy_status, self_declared_made_for_kids, contains_synthetic_media,
   title, created_by)
VALUES
  ('verify-0028-pub', 'verify-0028-acc', 'verify-0028-version', 'scheduled',
   now() + interval '1 hour', 'Europe/Moscow', 'private', false, true,
   'Verify clip', 'operator-1');

INSERT INTO publication_schedule_claims
  (publication_id, worker_id, lease_until, claimed_at)
VALUES
  ('verify-0028-pub', 'worker-1', now() + interval '5 minutes', now());

INSERT INTO publication_quota_reservations
  (publication_id, account_id, quota_day, minute_bucket, reserved_at)
VALUES
  ('verify-0028-pub', 'verify-0028-acc', DATE '2026-12-29',
   TIMESTAMPTZ '2026-12-29T10:00:00Z', now());

INSERT INTO publication_quota_counters (scope, scope_key, bucket, used)
VALUES
  ('project_day', '', '2026-12-29', 1),
  ('project_minute', '', '2026-12-29T10:00:00.000Z', 1),
  ('channel_day', 'verify-0028-acc', '2026-12-29', 1);

-- An unknown scope is rejected.
DO $$
BEGIN
  BEGIN
    INSERT INTO publication_quota_counters (scope, scope_key, bucket, used)
    VALUES ('unknown', '', '2026-12-29', 0);
    RAISE EXCEPTION 'unknown scope was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

-- A negative counter is rejected.
DO $$
BEGIN
  BEGIN
    INSERT INTO publication_quota_counters (scope, scope_key, bucket, used)
    VALUES ('project_day', 'other', '2026-12-29', -1);
    RAISE EXCEPTION 'negative counter was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

-- Deleting the publication removes its claim and reservation.
DELETE FROM publications WHERE id = 'verify-0028-pub';

DO $$
BEGIN
  IF (SELECT count(*) FROM publication_schedule_claims
      WHERE publication_id = 'verify-0028-pub') <> 0 THEN
    RAISE EXCEPTION 'claim was not removed with the publication';
  END IF;
  IF (SELECT count(*) FROM publication_quota_reservations
      WHERE publication_id = 'verify-0028-pub') <> 0 THEN
    RAISE EXCEPTION 'reservation was not removed with the publication';
  END IF;
END $$;

ROLLBACK;
