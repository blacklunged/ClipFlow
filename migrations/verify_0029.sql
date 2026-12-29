BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('verify-0029-work', 'operator-1', 'Catalog verification');

INSERT INTO artifacts
  (id, storage_key, size_bytes, sha256, kind, schema_version, media_type,
   validation_status)
VALUES
  ('verify-0029-artifact', 'objects/verify-0029', 10, repeat('a', 64),
   'video', 1, 'video/mp4', 'accepted');

INSERT INTO work_artifacts
  (id, work_id, artifact_id, role, origin, actor_id, filename, metadata)
VALUES
  ('verify-0029-link', 'verify-0029-work', 'verify-0029-artifact', 'video',
   'upload', 'operator-1', 'verify.mp4', '{}'::jsonb);

INSERT INTO artifact_tags
  (work_id, artifact_id, namespace, value, source, created_by)
VALUES
  ('verify-0029-work', 'verify-0029-artifact', 'topic', 'humor',
   'operator', 'operator-1');

DO $$
BEGIN
  BEGIN
    INSERT INTO artifact_tags
      (work_id, artifact_id, namespace, value, source, created_by)
    VALUES
      ('verify-0029-work', 'verify-0029-artifact', 'topic', 'humor',
       'operator', 'operator-2');
    RAISE EXCEPTION 'duplicate tag identity was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

INSERT INTO render_presets
  (work_id, preset_id, version, actor_id, fingerprint, snapshot)
VALUES
  ('verify-0029-work', 'preset-1', 1, 'operator-1', repeat('b', 64),
   '{"id":"preset-1","version":1,"processingPresetId":"funny-direct-v1","processingPresetVersion":1,"renderProfile":"youtube-shorts-pass-through-v1","layers":[],"captions":{"enabled":false,"styleId":null},"audioMix":null}'::jsonb);

INSERT INTO render_batches
  (id, work_id, actor_id, preset_id, preset_version, preset_fingerprint,
   fingerprint, cost_limit_micros, snapshot)
VALUES
  ('verify-batch-1', 'verify-0029-work', 'operator-1', 'preset-1', 1,
   repeat('c', 64), repeat('d', 64), NULL,
   '{"kind":"render-batch"}'::jsonb);

INSERT INTO render_batch_items
  (batch_id, artifact_id, sha256, role, request_key)
VALUES
  ('verify-batch-1', 'verify-0029-artifact', repeat('a', 64), 'source',
   repeat('e', 64));

DO $$
DECLARE
  caught boolean := false;
BEGIN
  BEGIN
    UPDATE render_presets SET snapshot = '{}'::jsonb
    WHERE work_id = 'verify-0029-work' AND preset_id = 'preset-1'
      AND version = 1;
  EXCEPTION WHEN raise_exception THEN
    caught := true;
  END;
  IF NOT caught THEN
    RAISE EXCEPTION 'render preset mutation was accepted';
  END IF;
END $$;

DO $$
BEGIN
  BEGIN
    INSERT INTO render_batches
      (id, work_id, actor_id, preset_id, preset_version, preset_fingerprint,
       fingerprint, cost_limit_micros, snapshot)
    VALUES
      ('verify-batch-2', 'verify-0029-work', 'operator-1', 'preset-1', 1,
       repeat('c', 64), repeat('d', 64), NULL,
       '{"kind":"render-batch"}'::jsonb);
    RAISE EXCEPTION 'duplicate logical batch was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
