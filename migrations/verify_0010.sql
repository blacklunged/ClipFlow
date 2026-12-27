BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('work-remote-verify', 'operator-1', 'Remote import verification');

INSERT INTO artifacts
  (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
VALUES
  ('artifact-remote-verify', 'video', 1, 'verify/remote.mp4', repeat('0', 64), 1,
   'video/mp4', 'accepted');

INSERT INTO pipeline_runs
  (id, work_id, operation, request_fingerprint, initiator_id, request_payload)
VALUES
  ('run-remote-verify', 'work-remote-verify', 'remoteFetch', repeat('1', 64),
   'operator-1', '{"kind":"remoteFetch","sourceId":"source-remote-verify","importId":"import-verify"}'::jsonb);

INSERT INTO pipeline_steps
  (id, run_id, stage, mode, status)
VALUES
  ('step-remote-verify', 'run-remote-verify', 'remoteFetch', 'automatic', 'queued');

INSERT INTO pipeline_attempts
  (id, step_id, attempt_no, status, worker_id, lease_until)
VALUES
  ('attempt-remote-verify', 'step-remote-verify', 1, 'running', 'operator-1',
   now() + interval '1 hour');

INSERT INTO sources
  (id, work_id, actor_id, input_kind, provider, adapter_version, status, role,
   url_fingerprint, host, request_fingerprint)
VALUES
  ('source-remote-verify', 'work-remote-verify', 'operator-1', 'directFile',
   'https-direct', '1', 'queued', 'video', repeat('a', 64), 'fixture.example',
   repeat('b', 64));

INSERT INTO source_url_credentials
  (id, source_id, source_revision, key_id, nonce, ciphertext, url_fingerprint, expires_at)
VALUES
  ('credential-remote-verify', 'source-remote-verify', 1, 'key-1',
   decode(repeat('01', 12), 'hex'), decode(repeat('02', 32), 'hex'),
   repeat('a', 64), now() + interval '1 hour');

INSERT INTO remote_imports
  (id, source_id, work_id, actor_id, credential_id, role, status,
   bytes_received, run_id, step_id)
VALUES
  ('import-verify', 'source-remote-verify', 'work-remote-verify', 'operator-1',
   'credential-remote-verify', 'video', 'queued', 0, 'run-remote-verify',
   'step-remote-verify');

INSERT INTO work_artifacts
  (id, work_id, artifact_id, role, origin, origin_ref, filename, actor_id)
VALUES
  ('link-remote-verify', 'work-remote-verify', 'artifact-remote-verify', 'video',
   'remoteFile', 'remote-import:import-verify', 'remote.mp4', 'operator-1');

DO $$
BEGIN
  BEGIN
    UPDATE remote_imports
    SET total_bytes = 1, bytes_received = 2
    WHERE id = 'import-verify';
    RAISE EXCEPTION 'Remote import bytes above total were accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE remote_imports
    SET bytes_received = 2, bytes_consumed = 1
    WHERE id = 'import-verify';
    RAISE EXCEPTION 'Remote import committed bytes above consumed were accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE remote_imports SET status = 'accepted' WHERE id = 'import-verify';
    RAISE EXCEPTION 'Accepted remote import without artifact was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO work_artifacts
      (id, work_id, artifact_id, role, origin, filename, actor_id)
    VALUES
      ('link-invalid-origin', 'work-remote-verify', 'artifact-remote-verify',
       'video', 'remoteFile-invalid', 'invalid.mp4', 'operator-1');
    RAISE EXCEPTION 'Unknown artifact origin was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  UPDATE pipeline_steps
  SET status = 'running', active_attempt_id = 'attempt-remote-verify'
  WHERE id = 'step-remote-verify';

  UPDATE pipeline_steps
  SET accepted_result_ref = '{"id":"artifact-remote-verify","revision":1}'::jsonb
  WHERE id = 'step-remote-verify';

  UPDATE pipeline_steps
  SET status = 'queued', active_attempt_id = NULL
  WHERE id = 'step-remote-verify';

  UPDATE pipeline_steps
  SET status = 'succeeded'
  WHERE id = 'step-remote-verify';

  BEGIN
    UPDATE pipeline_steps
    SET status = 'failed', active_attempt_id = NULL
    WHERE id = 'step-remote-verify';
    RAISE EXCEPTION 'Failed step with an accepted result was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  INSERT INTO pipeline_steps
    (id, run_id, stage, mode, status)
  VALUES
    ('step-remote-no-result', 'run-remote-verify', 'remoteFetch', 'automatic',
     'queued');

  BEGIN
    UPDATE pipeline_steps
    SET status = 'succeeded'
    WHERE id = 'step-remote-no-result';
    RAISE EXCEPTION 'Succeeded step without an accepted result was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
