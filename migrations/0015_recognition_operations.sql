CREATE TABLE recognition_operations (
  id text PRIMARY KEY,
  actor_id text NOT NULL,
  work_id text REFERENCES works(id) ON DELETE RESTRICT,
  pipeline_step_id text REFERENCES pipeline_steps(id) ON DELETE RESTRICT,
  pipeline_attempt_id text REFERENCES pipeline_attempts(id) ON DELETE RESTRICT,
  request_key text NOT NULL,
  request_fingerprint char(64) NOT NULL,
  budget_id text NOT NULL REFERENCES budgets(id) ON DELETE RESTRICT,
  request_payload jsonb NOT NULL,
  currency char(3) NOT NULL,
  estimated_micros bigint NOT NULL,
  state text NOT NULL,
  reconciliation_status text NOT NULL,
  provider_request_id text,
  actual_micros bigint,
  result_ref jsonb,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz,
  reconciled_at timestamptz,
  CONSTRAINT recognition_operations_actor_request_unique UNIQUE (
    actor_id, request_key
  ),
  CONSTRAINT recognition_operations_id_valid CHECK (
    length(id) BETWEEN 1 AND 128 AND id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT recognition_operations_actor_valid CHECK (
    length(actor_id) BETWEEN 1 AND 128 AND actor_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT recognition_operations_request_key_valid CHECK (
    length(request_key) BETWEEN 1 AND 128 AND request_key !~ '[[:cntrl:]]'
  ),
  CONSTRAINT recognition_operations_fingerprint_valid CHECK (
    request_fingerprint ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT recognition_operations_budget_id_valid CHECK (
    length(budget_id) BETWEEN 1 AND 128 AND budget_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT recognition_operations_request_object CHECK (
    jsonb_typeof(request_payload) = 'object'
  ),
  CONSTRAINT recognition_operations_currency_valid CHECK (
    currency ~ '^[A-Z]{3}$'
  ),
  CONSTRAINT recognition_operations_estimate_range CHECK (
    estimated_micros BETWEEN 0 AND 9223372036854775807
  ),
  CONSTRAINT recognition_operations_state_valid CHECK (
    state IN (
      'prepared', 'dispatched', 'uncertain', 'succeeded',
      'not_charged', 'failed'
    )
  ),
  CONSTRAINT recognition_operations_reconciliation_valid CHECK (
    reconciliation_status IN (
      'not_required', 'pending', 'completed', 'no_charge'
    )
  ),
  CONSTRAINT recognition_operations_state_reconciliation_valid CHECK (
    (state = 'prepared' AND reconciliation_status = 'not_required') OR
    (state = 'dispatched' AND reconciliation_status IN (
      'not_required', 'pending'
    )) OR
    (state = 'uncertain' AND reconciliation_status = 'pending') OR
    (state = 'succeeded' AND reconciliation_status IN (
      'pending', 'completed'
    )) OR
    (state = 'not_charged' AND reconciliation_status = 'no_charge') OR
    (state = 'failed' AND reconciliation_status = 'not_required')
  ),
  CONSTRAINT recognition_operations_provider_request_valid CHECK (
    provider_request_id IS NULL OR (
      length(provider_request_id) BETWEEN 1 AND 256 AND
      provider_request_id !~ '[[:cntrl:]]'
    )
  ),
  CONSTRAINT recognition_operations_actual_range CHECK (
    actual_micros IS NULL OR
    actual_micros BETWEEN 0 AND 9223372036854775807
  ),
  CONSTRAINT recognition_operations_result_ref_object CHECK (
    result_ref IS NULL OR jsonb_typeof(result_ref) = 'object'
  ),
  CONSTRAINT recognition_operations_error_code_valid CHECK (
    error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'
  ),
  CONSTRAINT recognition_operations_dispatch_time_valid CHECK (
    (state = 'prepared' AND dispatched_at IS NULL) OR
    (state <> 'prepared' AND dispatched_at IS NOT NULL)
  ),
  CONSTRAINT recognition_operations_reconciled_time_valid CHECK (
    (reconciliation_status IN ('completed', 'no_charge') AND
     reconciled_at IS NOT NULL) OR
    (reconciliation_status IN ('not_required', 'pending') AND
     reconciled_at IS NULL)
  )
);

CREATE INDEX recognition_operations_actor_created_idx
  ON recognition_operations (actor_id, created_at DESC, id);

CREATE INDEX recognition_operations_state_updated_idx
  ON recognition_operations (state, reconciliation_status, updated_at, id);

CREATE INDEX recognition_operations_attempt_idx
  ON recognition_operations (pipeline_attempt_id, created_at, id)
  WHERE pipeline_attempt_id IS NOT NULL;

CREATE INDEX recognition_operations_step_idx
  ON recognition_operations (pipeline_step_id, created_at, id)
  WHERE pipeline_step_id IS NOT NULL;
