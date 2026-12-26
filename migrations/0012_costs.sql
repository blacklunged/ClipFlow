CREATE TABLE cost_entries (
  id text PRIMARY KEY,
  operation_id text NOT NULL,
  kind text NOT NULL,
  status text NOT NULL,
  actor_id text NOT NULL,
  work_id text REFERENCES works(id) ON DELETE RESTRICT,
  pipeline_attempt_id text REFERENCES pipeline_attempts(id) ON DELETE RESTRICT,
  currency char(3) NOT NULL,
  amount_micros bigint NOT NULL,
  request_fingerprint char(64) NOT NULL,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  reserve_id text REFERENCES cost_entries(id) ON DELETE RESTRICT,
  release_actor_id text,
  release_reason text,
  release_fingerprint char(64),
  release_evidence jsonb,
  release_metadata jsonb,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cost_entries_operation_kind_unique UNIQUE (operation_id, kind),
  CONSTRAINT cost_entries_id_length CHECK (length(id) BETWEEN 1 AND 128),
  CONSTRAINT cost_entries_operation_id_valid CHECK (
    length(operation_id) BETWEEN 1 AND 128 AND
    operation_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT cost_entries_kind_valid CHECK (
    kind IN ('estimate', 'reserve', 'actual')
  ),
  CONSTRAINT cost_entries_actor_id_valid CHECK (
    length(actor_id) BETWEEN 1 AND 128 AND
    actor_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT cost_entries_currency_valid CHECK (
    currency ~ '^[A-Z]{3}$'
  ),
  CONSTRAINT cost_entries_amount_micros_range CHECK (
    amount_micros BETWEEN 0 AND 9223372036854775807
  ),
  CONSTRAINT cost_entries_request_fingerprint_valid CHECK (
    request_fingerprint ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT cost_entries_evidence_object CHECK (
    jsonb_typeof(evidence) = 'object'
  ),
  CONSTRAINT cost_entries_metadata_object CHECK (
    jsonb_typeof(metadata) = 'object'
  ),
  CONSTRAINT cost_entries_kind_status_valid CHECK (
    (kind IN ('estimate', 'actual') AND status = 'recorded') OR
    (kind = 'reserve' AND status IN ('active', 'settled', 'released'))
  ),
  CONSTRAINT cost_entries_reserve_link_valid CHECK (
    reserve_id IS NULL OR (kind = 'actual' AND reserve_id <> id)
  ),
  CONSTRAINT cost_entries_release_actor_valid CHECK (
    release_actor_id IS NULL OR (
      length(release_actor_id) BETWEEN 1 AND 128 AND
      release_actor_id !~ '[[:cntrl:]]'
    )
  ),
  CONSTRAINT cost_entries_release_reason_valid CHECK (
    release_reason IS NULL OR (
      length(release_reason) BETWEEN 1 AND 512 AND
      length(btrim(release_reason)) > 0
    )
  ),
  CONSTRAINT cost_entries_release_fingerprint_valid CHECK (
    release_fingerprint IS NULL OR
    release_fingerprint ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT cost_entries_release_evidence_object CHECK (
    release_evidence IS NULL OR jsonb_typeof(release_evidence) = 'object'
  ),
  CONSTRAINT cost_entries_release_metadata_object CHECK (
    release_metadata IS NULL OR jsonb_typeof(release_metadata) = 'object'
  ),
  CONSTRAINT cost_entries_release_fields_valid CHECK (
    (
      status = 'released' AND
      release_actor_id IS NOT NULL AND
      release_reason IS NOT NULL AND
      release_fingerprint IS NOT NULL AND
      release_evidence IS NOT NULL AND
      release_metadata IS NOT NULL
    ) OR (
      status <> 'released' AND
      release_actor_id IS NULL AND
      release_reason IS NULL AND
      release_fingerprint IS NULL AND
      release_evidence IS NULL AND
      release_metadata IS NULL
    )
  ),
  CONSTRAINT cost_entries_closed_at_valid CHECK (
    (
      kind = 'reserve' AND status IN ('settled', 'released') AND
      closed_at IS NOT NULL
    ) OR (
      (kind <> 'reserve' OR status = 'active') AND
      closed_at IS NULL
    )
  )
);

CREATE UNIQUE INDEX cost_entries_one_settlement_per_reserve_idx
  ON cost_entries (reserve_id)
  WHERE reserve_id IS NOT NULL;

CREATE INDEX cost_entries_work_created_idx
  ON cost_entries (work_id, created_at, id)
  WHERE work_id IS NOT NULL;

CREATE INDEX cost_entries_attempt_created_idx
  ON cost_entries (pipeline_attempt_id, created_at, id)
  WHERE pipeline_attempt_id IS NOT NULL;

CREATE INDEX cost_entries_currency_usage_idx
  ON cost_entries (currency, kind, status);
