BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('verify-0023-work', 'operator-1', 'Publication verification');

INSERT INTO artifacts
  (id, storage_key, size_bytes, sha256, kind, schema_version, media_type,
   validation_status)
VALUES
  ('verify-0023-video', '/private/verify-0023.mp4', 2048, repeat('c', 64),
   'video', 1, 'video/mp4', 'accepted');

INSERT INTO work_artifacts
  (id, work_id, artifact_id, role, origin, actor_id, filename, metadata)
VALUES
  ('verify-0023-link', 'verify-0023-work', 'verify-0023-video', 'video',
   'upload', 'operator-1', 'verify-0023.mp4', '{}'::jsonb);

INSERT INTO clip_versions
  (id, work_id, clip_id, revision, link_id, artifact_id, sha256, size_bytes,
   filename, actor_id, provenance, report_id, quality, snapshot_version,
   snapshot, input_fingerprint)
VALUES
  ('verify-0023-version', 'verify-0023-work', 'verify-0023-clip', 1,
   'verify-0023-link', 'verify-0023-video', repeat('c', 64), 2048,
   'verify-0023.mp4', 'operator-1',
   jsonb_build_object('kind', 'external'),
   'verify-0023-report',
   jsonb_build_object('passed', true, 'observed', '{}'::jsonb, 'findings', '[]'::jsonb),
   1,
   jsonb_build_object(
     'version', jsonb_build_object(
       'id', 'verify-0023-version',
       'workId', 'verify-0023-work',
       'clipId', 'verify-0023-clip',
       'revision', 1,
       'linkId', 'verify-0023-link',
       'artifactId', 'verify-0023-video',
       'sha256', repeat('c', 64),
       'sizeBytes', 2048,
       'filename', 'verify-0023.mp4',
       'profile', NULL
     ),
     'provenance', jsonb_build_object('kind', 'external'),
     'render', '{}'::jsonb,
     'inputs', '[]'::jsonb,
     'captions', 'null'::jsonb
   ),
   repeat('d', 64));

INSERT INTO social_accounts (id, platform, external_channel_id, display_name, status)
VALUES
  ('verify-acc-a', 'youtube', 'UC_verify_a', 'Channel A', 'active'),
  ('verify-acc-b', 'youtube', 'UC_verify_b', 'Channel B', 'active'),
  ('verify-acc-c', 'youtube', 'UC_verify_c', 'Channel C', 'active');

-- A first default publication on channel A is accepted.
INSERT INTO publications
  (id, account_id, clip_version_id, state, scheduled_at, timezone,
   privacy_status, self_declared_made_for_kids, contains_synthetic_media,
   title, created_by)
VALUES
  ('verify-pub-1', 'verify-acc-a', 'verify-0023-version', 'scheduled',
   now() + interval '1 hour', 'Europe/Moscow', 'private', false, true,
   'Verify clip', 'operator-1');

INSERT INTO publication_schedule_revisions
  (publication_id, revision, scheduled_at, timezone, actor_id)
VALUES
  ('verify-pub-1', 1, now() + interval '1 hour', 'Europe/Moscow', 'operator-1');

INSERT INTO publication_attempts
  (id, publication_id, attempt_no, state, worker_id, lease_until)
VALUES
  ('verify-att-1', 'verify-pub-1', 1, 'started', 'worker-1',
   now() + interval '5 minutes');

INSERT INTO publication_events (id, publication_id, event_type, to_state, actor_id)
VALUES ('verify-evt-1', 'verify-pub-1', 'scheduled', 'scheduled', 'operator-1');

-- A second occupying publication for the same (clip_version, account) fails.
DO $$
BEGIN
  BEGIN
    INSERT INTO publications
      (id, account_id, clip_version_id, state, scheduled_at, timezone,
       privacy_status, self_declared_made_for_kids, contains_synthetic_media,
       title, created_by)
    VALUES
      ('verify-pub-2', 'verify-acc-a', 'verify-0023-version', 'scheduled',
       now() + interval '2 hours', 'Europe/Moscow', 'private', false, true,
       'Verify clip', 'operator-1');
    RAISE EXCEPTION 'duplicate (clip_version, account) was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

-- Publishing the same ClipVersion to a second channel without an override
-- conflicts, and the normal path must not create an override row.
DO $$
BEGIN
  BEGIN
    INSERT INTO publications
      (id, account_id, clip_version_id, state, scheduled_at, timezone,
       privacy_status, self_declared_made_for_kids, contains_synthetic_media,
       title, created_by)
    VALUES
      ('verify-pub-3', 'verify-acc-b', 'verify-0023-version', 'scheduled',
       now() + interval '3 hours', 'Europe/Moscow', 'private', false, true,
       'Verify clip', 'operator-1');
    RAISE EXCEPTION 'second channel without override was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

DO $$
BEGIN
  IF (SELECT count(*) FROM publication_overrides) <> 0 THEN
    RAISE EXCEPTION 'normal conflict created an override row';
  END IF;
END $$;

-- An override without explicit risk confirmation must not be persisted.
DO $$
BEGIN
  BEGIN
    INSERT INTO publication_overrides
      (id, clip_version_id, actor_id, reason, confirmed_risk)
    VALUES
      ('verify-ovr-unconfirmed', 'verify-0023-version', 'operator-1',
       'Risk was not confirmed', false);
    RAISE EXCEPTION 'unconfirmed override was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

-- An explicit override records actor, reason, risk confirmation, time and the
-- channel list, then unlocks publication on channel B.
INSERT INTO publication_overrides
  (id, clip_version_id, actor_id, reason, confirmed_risk)
VALUES
  ('verify-ovr-1', 'verify-0023-version', 'operator-1',
   'Reuse the same approved version for the pilot channel', true);

INSERT INTO publication_override_channels (override_id, account_id)
VALUES ('verify-ovr-1', 'verify-acc-b');

INSERT INTO publications
  (id, account_id, clip_version_id, override_id, state, scheduled_at,
   timezone, privacy_status, self_declared_made_for_kids,
   contains_synthetic_media, title, created_by)
VALUES
  ('verify-pub-4', 'verify-acc-b', 'verify-0023-version', 'verify-ovr-1',
   'scheduled', now() + interval '4 hours', 'Europe/Moscow', 'private', false,
   true, 'Verify clip', 'operator-1');

-- Even with an override, the same (clip_version, account) pair stays unique.
DO $$
BEGIN
  BEGIN
    INSERT INTO publications
      (id, account_id, clip_version_id, override_id, state, scheduled_at,
       timezone, privacy_status, self_declared_made_for_kids,
       contains_synthetic_media, title, created_by)
    VALUES
      ('verify-pub-5', 'verify-acc-b', 'verify-0023-version', 'verify-ovr-1',
       'scheduled', now() + interval '5 hours', 'Europe/Moscow', 'private',
       false, true, 'Verify clip', 'operator-1');
    RAISE EXCEPTION 'duplicate pair with override was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

-- The override unlocks only the channels it lists.
DO $$
BEGIN
  BEGIN
    INSERT INTO publications
      (id, account_id, clip_version_id, override_id, state, scheduled_at,
       timezone, privacy_status, self_declared_made_for_kids,
       contains_synthetic_media, title, created_by)
    VALUES
      ('verify-pub-6', 'verify-acc-c', 'verify-0023-version', 'verify-ovr-1',
       'scheduled', now() + interval '6 hours', 'Europe/Moscow', 'private',
       false, true, 'Verify clip', 'operator-1');
    RAISE EXCEPTION 'override allowed an unlisted channel';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL;
  END;
END $$;

-- Schedule revision numbers are unique per publication.
DO $$
BEGIN
  BEGIN
    INSERT INTO publication_schedule_revisions
      (publication_id, revision, scheduled_at, timezone, actor_id)
    VALUES
      ('verify-pub-1', 1, now() + interval '7 hours', 'Europe/Moscow',
       'operator-1');
    RAISE EXCEPTION 'duplicate schedule revision was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

-- Only one attempt per publication may be in progress.
DO $$
BEGIN
  BEGIN
    INSERT INTO publication_attempts
      (id, publication_id, attempt_no, state, worker_id, lease_until)
    VALUES
      ('verify-att-2', 'verify-pub-1', 2, 'started', 'worker-2',
       now() + interval '5 minutes');
    RAISE EXCEPTION 'second active attempt was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

-- A started attempt must carry a worker and lease.
DO $$
BEGIN
  BEGIN
    INSERT INTO publication_attempts
      (id, publication_id, attempt_no, state, worker_id, lease_until)
    VALUES ('verify-att-3', 'verify-pub-1', 3, 'started', NULL, NULL);
    RAISE EXCEPTION 'started attempt without lease was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

-- A published publication must carry an external video id.
DO $$
BEGIN
  BEGIN
    INSERT INTO publications
      (id, account_id, clip_version_id, state, scheduled_at, timezone,
       privacy_status, self_declared_made_for_kids, contains_synthetic_media,
       title, created_by)
    VALUES
      ('verify-pub-7', 'verify-acc-a', 'verify-0023-version', 'published',
       now() + interval '8 hours', 'Europe/Moscow', 'public', false, true,
       'Verify clip', 'operator-1');
    RAISE EXCEPTION 'published publication without external id was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

-- History tables are append-only.
DO $$
DECLARE
  caught boolean := false;
BEGIN
  BEGIN
    UPDATE publication_events SET event_type = 'mutated' WHERE id = 'verify-evt-1';
  EXCEPTION WHEN raise_exception THEN
    caught := true;
  END;
  IF NOT caught THEN
    RAISE EXCEPTION 'publication event mutation was accepted';
  END IF;
END $$;

DO $$
DECLARE
  caught boolean := false;
BEGIN
  BEGIN
    DELETE FROM publication_schedule_revisions
    WHERE publication_id = 'verify-pub-1' AND revision = 1;
  EXCEPTION WHEN raise_exception THEN
    caught := true;
  END;
  IF NOT caught THEN
    RAISE EXCEPTION 'schedule revision deletion was accepted';
  END IF;
END $$;

ROLLBACK;
