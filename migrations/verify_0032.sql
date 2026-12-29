BEGIN;

INSERT INTO works (id, title, owner_id) VALUES ('verify-0032-work', 'Publishing workspace', 'verify-0032-owner');
INSERT INTO artifacts
  (id, kind, schema_version, storage_key, storage_backend, sha256, size_bytes,
   media_type, validation_status)
VALUES
  ('verify-0032-artifact', 'clip', 1, 'verify/0032', 'local', repeat('a', 64), 12,
   'video/mp4', 'accepted');
INSERT INTO work_artifacts
  (id, work_id, artifact_id, role, origin, filename, actor_id)
VALUES
  ('verify-0032-link', 'verify-0032-work', 'verify-0032-artifact', 'clip', 'upload', 'clip.mp4', 'verify-0032-owner');
INSERT INTO clip_versions
  (id, work_id, clip_id, revision, link_id, artifact_id, sha256, size_bytes,
   filename, actor_id, provenance, report_id, quality, snapshot, input_fingerprint)
VALUES
  ('verify-0032-version', 'verify-0032-work', 'verify-0032-clip', 1,
   'verify-0032-link', 'verify-0032-artifact', repeat('a', 64), 12,
   'clip.mp4', 'verify-0032-owner', '{"kind":"external"}',
   'verify-0032-report', '{"passed":true}',
   jsonb_build_object(
     'version', jsonb_build_object(
       'id', 'verify-0032-version', 'workId', 'verify-0032-work',
       'clipId', 'verify-0032-clip', 'revision', 1, 'linkId', 'verify-0032-link',
       'artifactId', 'verify-0032-artifact', 'sha256', repeat('a', 64),
       'sizeBytes', 12, 'filename', 'clip.mp4', 'profile', NULL
     ),
     'provenance', '{"kind":"external"}'::jsonb,
     'render', '{}'::jsonb, 'inputs', '[]'::jsonb, 'captions', NULL
   ),
   repeat('b', 64));
INSERT INTO social_accounts
  (id, platform, external_channel_id, display_name, status, channel_url, current_campaign)
VALUES
  ('verify-0032-account', 'youtube', 'UC_verify_0032', 'Publishing channel',
   'active', 'https://youtube.test/channel', 'Winter');
INSERT INTO clip_reviews
  (id, version_id, artifact_id, revision, sha256, actor_id, decision, snapshot)
VALUES
  ('00000000-0000-4000-8000-000000000032', 'verify-0032-version',
   'verify-0032-artifact', 1, repeat('a', 64), 'verify-0032-owner', 'approved',
   '{"version":{"quality":{"passed":true}},"provenance":{},"render":{},"captions":null}');
INSERT INTO manual_publications
  (id, clip_version_id, account_id, published_url, published_at,
   title_snapshot, campaign_snapshot, created_by)
VALUES
  ('verify-0032-publication', 'verify-0032-version', 'verify-0032-account',
   'https://youtube.test/watch?v=verify', now(), 'clip.mp4', 'Winter', 'verify-0032-owner');
DO $$
BEGIN
  BEGIN
    INSERT INTO manual_publications
      (id, clip_version_id, account_id, published_url, published_at,
       title_snapshot, campaign_snapshot, created_by)
    VALUES
      ('verify-0032-publication-duplicate', 'verify-0032-version', 'verify-0032-account',
       'https://youtube.test/watch?v=verify', now(), 'clip.mp4', 'Winter', 'verify-0032-owner');
    RAISE EXCEPTION 'duplicate manual publication was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END;
$$;

INSERT INTO clip_version_media_removals
  (version_id, artifact_id, sha256, actor_id, status, reason)
VALUES
  ('verify-0032-version', 'verify-0032-artifact', repeat('a', 64),
   'verify-0032-owner', 'pending', 'final_object');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM manual_publications mp
    JOIN clip_version_media_removals m ON m.version_id = mp.clip_version_id
    WHERE mp.id = 'verify-0032-publication' AND m.status = 'pending'
  ) THEN
    RAISE EXCEPTION 'manual publication history did not survive media removal';
  END IF;
END;
$$;

ROLLBACK;
