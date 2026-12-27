BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('work-recognition-verify', 'operator-1', 'Recognition verification');

INSERT INTO pipeline_runs
  (id, work_id, operation, request_fingerprint, initiator_id)
VALUES
  ('run-recognition-verify', 'work-recognition-verify', 'transcribe',
   repeat('a', 64), 'operator-1');

INSERT INTO pipeline_steps (id, run_id, stage, mode, status)
VALUES ('step-recognition-verify', 'run-recognition-verify', 'transcribe',
        'automatic', 'queued');

INSERT INTO pipeline_attempts
  (id, step_id, attempt_no, status, worker_id, lease_until)
VALUES ('attempt-recognition-verify', 'step-recognition-verify', 1,
        'running', 'worker-1', now() + interval '1 hour');

INSERT INTO budgets
  (id, scope, period_start, period_end, currency, limit_micros)
VALUES ('budget-recognition-verify', 'provider:deepgram',
        '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 'USD', 9999999);

INSERT INTO recognition_operations
  (id, actor_id, work_id, pipeline_step_id, pipeline_attempt_id,
   request_key, request_fingerprint, budget_id, request_payload,
   currency, estimated_micros, state, reconciliation_status)
VALUES
  ('recognition-verify', 'operator-1', 'work-recognition-verify',
   'step-recognition-verify', 'attempt-recognition-verify', 'request-1',
   repeat('b', 64), 'budget-recognition-verify', '{"version":1}'::jsonb,
   'USD', 9007199254740993, 'prepared', 'not_required');

UPDATE recognition_operations
SET state = 'dispatched', dispatched_at = now(), updated_at = now()
WHERE id = 'recognition-verify';

UPDATE recognition_operations
SET state = 'uncertain', reconciliation_status = 'pending',
    provider_request_id = 'provider-request-1',
    error_code = 'ADAPTER_TIMEOUT', updated_at = now()
WHERE id = 'recognition-verify';

UPDATE recognition_operations
SET state = 'succeeded', reconciliation_status = 'completed',
    actual_micros = 9007199254740992,
    reconciled_at = now(), updated_at = now()
WHERE id = 'recognition-verify';

DO $$
DECLARE
  stored_estimate bigint;
  stored_actual bigint;
BEGIN
  SELECT estimated_micros, actual_micros
  INTO stored_estimate, stored_actual
  FROM recognition_operations
  WHERE id = 'recognition-verify';

  IF stored_estimate <> 9007199254740993::bigint THEN
    RAISE EXCEPTION 'Exact recognition estimate was not preserved';
  END IF;
  IF stored_actual <> 9007199254740992::bigint THEN
    RAISE EXCEPTION 'Exact recognition actual cost was not preserved';
  END IF;

  BEGIN
    INSERT INTO recognition_operations
      (id, actor_id, request_key, request_fingerprint, budget_id,
       request_payload, currency, estimated_micros, state,
       reconciliation_status)
    VALUES
      ('recognition-duplicate-verify', 'operator-1', 'request-1',
       repeat('c', 64), 'budget-recognition-verify', '{}'::jsonb,
       'USD', 1, 'prepared', 'not_required');
    RAISE EXCEPTION 'Duplicate recognition request key was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE recognition_operations
    SET state = 'uncertain', reconciliation_status = 'completed'
    WHERE id = 'recognition-verify';
    RAISE EXCEPTION 'Incompatible recognition states were accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO recognition_operations
      (id, actor_id, request_key, request_fingerprint, budget_id,
       request_payload, currency, estimated_micros, state,
       reconciliation_status, dispatched_at)
    VALUES
      ('recognition-negative-verify', 'operator-1', 'request-negative',
       repeat('d', 64), 'budget-recognition-verify', '{}'::jsonb,
       'USD', -1, 'dispatched', 'not_required', now());
    RAISE EXCEPTION 'Negative recognition estimate was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
