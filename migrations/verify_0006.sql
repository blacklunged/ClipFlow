BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('work-pipeline-verify', 'operator-1', 'Pipeline verification');

INSERT INTO pipeline_runs
  (id, work_id, operation, request_key, request_fingerprint, initiator_id)
VALUES
  ('run-pipeline-verify', 'work-pipeline-verify', 'render', 'request-1',
   'fingerprint-1', 'operator-1');

DO $$
BEGIN
  BEGIN
    INSERT INTO pipeline_runs
      (id, work_id, operation, request_key, request_fingerprint, initiator_id)
    VALUES
      ('run-pipeline-duplicate', 'work-pipeline-verify', 'render', 'request-1',
       'fingerprint-2', 'operator-1');
    RAISE EXCEPTION 'Duplicate pipeline request key was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

INSERT INTO pipeline_steps
  (id, run_id, stage, mode, status)
VALUES
  ('step-manual-verify', 'run-pipeline-verify', 'transcription', 'manual',
   'waiting_manual'),
  ('step-cancel-verify', 'run-pipeline-verify', 'publish', 'automatic',
   'pending');

INSERT INTO pipeline_steps
  (id, run_id, stage, mode, status, active_attempt_id)
VALUES
  ('step-result-verify', 'run-pipeline-verify', 'render', 'automatic',
   'running', 'attempt-verify');

INSERT INTO pipeline_attempts
  (id, step_id, attempt_no, status, worker_id, lease_until)
VALUES
  ('attempt-verify', 'step-result-verify', 1, 'running', 'worker-1',
   now() + interval '1 minute'),
  ('attempt-old-verify', 'step-result-verify', 2, 'expired', 'worker-2',
   now() - interval '1 minute');

DO $$
BEGIN
  BEGIN
    INSERT INTO pipeline_attempts
      (id, step_id, attempt_no, status, worker_id, lease_until)
    VALUES
      ('attempt-second-running', 'step-result-verify', 3, 'running', 'worker-3',
       now() + interval '1 minute');
    RAISE EXCEPTION 'A second running attempt was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

UPDATE pipeline_steps
SET status = 'succeeded',
    active_attempt_id = NULL,
    accepted_result_ref = '{"id":"artifact-result-1"}'::jsonb
WHERE id = 'step-result-verify';

DO $$
BEGIN
  BEGIN
    UPDATE pipeline_steps
    SET accepted_result_ref = '{"id":"artifact-result-2"}'::jsonb
    WHERE id = 'step-result-verify';
    RAISE EXCEPTION 'Accepted pipeline result was replaced';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

UPDATE pipeline_steps
SET status = 'cancelled'
WHERE id = 'step-cancel-verify';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pipeline_steps
    WHERE id = 'step-manual-verify'
      AND status = 'waiting_manual'
      AND active_attempt_id IS NULL
  ) OR NOT EXISTS (
    SELECT 1 FROM pipeline_steps
    WHERE id = 'step-cancel-verify'
      AND status = 'cancelled'
      AND active_attempt_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Manual wait or cancellation without an active attempt failed';
  END IF;
END $$;

ROLLBACK;
