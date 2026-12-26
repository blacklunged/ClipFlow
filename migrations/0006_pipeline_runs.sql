CREATE TABLE pipeline_runs (
  id text PRIMARY KEY,
  work_id text NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
  operation text NOT NULL CHECK (length(operation) > 0),
  request_key text,
  request_fingerprint text NOT NULL CHECK (length(request_fingerprint) > 0),
  initiator_id text NOT NULL CHECK (length(initiator_id) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (request_key IS NULL OR length(request_key) > 0)
);

CREATE UNIQUE INDEX pipeline_runs_request_unique
  ON pipeline_runs (work_id, operation, initiator_id, request_key)
  WHERE request_key IS NOT NULL;

CREATE INDEX pipeline_runs_work_created_idx
  ON pipeline_runs (work_id, created_at, id);

CREATE TABLE pipeline_steps (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
  stage text NOT NULL CHECK (length(stage) > 0),
  input_refs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(input_refs) = 'array'),
  mode text NOT NULL CHECK (mode IN ('automatic', 'manual')),
  status text NOT NULL CHECK (status IN (
    'pending', 'queued', 'running', 'waiting_manual', 'waiting_review',
    'succeeded', 'failed', 'skipped', 'cancelled'
  )),
  active_attempt_id text,
  next_attempt_at timestamptz,
  accepted_result_ref jsonb CHECK (
    accepted_result_ref IS NULL OR jsonb_typeof(accepted_result_ref) = 'object'
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'succeeded') = (accepted_result_ref IS NOT NULL)),
  CHECK ((status = 'running') = (active_attempt_id IS NOT NULL))
);

CREATE INDEX pipeline_steps_dispatch_idx
  ON pipeline_steps (status, next_attempt_at, created_at, id);

CREATE INDEX pipeline_steps_run_created_idx
  ON pipeline_steps (run_id, created_at, id);

CREATE TABLE pipeline_attempts (
  id text PRIMARY KEY,
  step_id text NOT NULL REFERENCES pipeline_steps(id) ON DELETE CASCADE,
  attempt_no integer NOT NULL CHECK (attempt_no > 0),
  status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled', 'expired')),
  worker_id text,
  lease_until timestamptz,
  heartbeat_at timestamptz,
  progress jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(progress) = 'object'),
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (step_id, attempt_no),
  CHECK (worker_id IS NULL OR length(worker_id) > 0),
  CHECK (failure_code IS NULL OR length(failure_code) > 0)
);

CREATE INDEX pipeline_attempts_expired_idx
  ON pipeline_attempts (status, lease_until, id);

CREATE UNIQUE INDEX pipeline_attempts_one_running_idx
  ON pipeline_attempts (step_id)
  WHERE status = 'running';

ALTER TABLE pipeline_steps
  ADD CONSTRAINT pipeline_steps_active_attempt_fk
  FOREIGN KEY (active_attempt_id) REFERENCES pipeline_attempts(id)
  ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE pipeline_attempts
  ADD CONSTRAINT pipeline_attempts_running_lease
  CHECK (
    status <> 'running' OR (worker_id IS NOT NULL AND lease_until IS NOT NULL)
  );

CREATE FUNCTION pipeline_steps_guard_accepted_result()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.accepted_result_ref IS NOT NULL
     AND NEW.accepted_result_ref IS DISTINCT FROM OLD.accepted_result_ref THEN
    RAISE EXCEPTION 'pipeline step already has an accepted result'
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER pipeline_steps_accepted_result_immutable
BEFORE UPDATE ON pipeline_steps
FOR EACH ROW
EXECUTE FUNCTION pipeline_steps_guard_accepted_result();
