BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('verify-0021-work', 'operator-1', 'Candidate verification');

INSERT INTO artifacts
  (id, storage_key, size_bytes, sha256, kind, schema_version, media_type,
   validation_status)
VALUES
  ('verify-0021-video', '/private/verify.mp4', 1024,
   repeat('a', 64), 'video', 1, 'video/mp4', 'accepted');

INSERT INTO work_artifacts
  (id, work_id, artifact_id, role, origin, actor_id, filename, metadata)
VALUES
  ('verify-0021-link', 'verify-0021-work', 'verify-0021-video', 'video',
   'upload', 'operator-1', 'verify.mp4', '{}');

INSERT INTO highlight_revisions
  (highlight_id, revision, work_id, source_artifact_id, source_duration_ms,
   start_ms, punchline_ms, end_ms, hook_start_ms, last_sentence_end_ms,
   sentences, framing, candidate_id, selection_run_id, origin, actor_id)
VALUES
  ('verify-candidate', 1, 'verify-0021-work', 'verify-0021-video', 60000,
   10000, 22000, 30000, 10000, 29000,
   '[{"startMs":10000,"endMs":16000,"text":"setup"}]'::jsonb,
   '{"mode":"center","sourceWidth":1280,"sourceHeight":720,"boxes":[]}'::jsonb,
   'clip-1', 'run-1', 'clipyyy', 'operator-1');

DO $$
BEGIN
  BEGIN
    INSERT INTO highlight_revisions
      (highlight_id, revision, work_id, source_artifact_id, source_duration_ms,
       start_ms, punchline_ms, end_ms, hook_start_ms, last_sentence_end_ms,
       sentences, framing, candidate_id, selection_run_id, origin, actor_id)
    VALUES
      ('verify-invalid', 1, 'verify-0021-work', 'verify-0021-video', 60000,
       10000, 22000, 30000, 25000, 29000,
       '[{"startMs":10000,"endMs":29000,"text":"invalid"}]'::jsonb,
       '{}'::jsonb, 'clip-2', 'run-1', 'clipyyy', 'operator-1');
    RAISE EXCEPTION 'invalid candidate was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
