CREATE TABLE remote_imports (
  id text PRIMARY KEY,
  source_id text NOT NULL REFERENCES sources(id) ON DELETE RESTRICT,
  work_id text NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
  actor_id text NOT NULL CHECK (length(actor_id) > 0),
  credential_id text NOT NULL REFERENCES source_url_credentials(id) ON DELETE RESTRICT,
  role text NOT NULL CHECK (role IN ('video', 'audio', 'image')),
  status text NOT NULL CHECK (status IN (
    'queued', 'fetching', 'validating', 'accepted', 'failed', 'expired'
  )),
  staging_key text CHECK (
    staging_key IS NULL OR
    (length(staging_key) > 0 AND length(staging_key) <= 128 AND staging_key !~ '[/\\]')
  ),
  bytes_received bigint NOT NULL DEFAULT 0 CHECK (bytes_received >= 0),
  bytes_consumed bigint NOT NULL DEFAULT 0 CHECK (bytes_consumed >= 0),
  total_bytes bigint CHECK (total_bytes IS NULL OR total_bytes >= 0),
  version_identity text CHECK (version_identity IS NULL OR length(version_identity) > 0),
  sha256 char(64) CHECK (sha256 IS NULL OR sha256 ~ '^[a-f0-9]{64}$'),
  attempt_no integer NOT NULL DEFAULT 0 CHECK (attempt_no >= 0),
  artifact_id text REFERENCES artifacts(id) ON DELETE RESTRICT,
  failure_code text CHECK (failure_code IS NULL OR length(failure_code) > 0),
  run_id text NOT NULL REFERENCES pipeline_runs(id) ON DELETE RESTRICT,
  step_id text NOT NULL REFERENCES pipeline_steps(id) ON DELETE RESTRICT,
  first_started_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (total_bytes IS NULL OR bytes_received <= total_bytes),
  CHECK (bytes_consumed >= bytes_received),
  CHECK ((status = 'accepted') = (artifact_id IS NOT NULL)),
  UNIQUE (run_id),
  UNIQUE (step_id)
);

CREATE INDEX remote_imports_source_created_idx
  ON remote_imports (source_id, created_at DESC, id DESC);

CREATE INDEX remote_imports_work_created_idx
  ON remote_imports (work_id, created_at, id);

ALTER TABLE work_artifacts
  DROP CONSTRAINT work_artifacts_origin_valid,
  ADD CONSTRAINT work_artifacts_origin_valid
    CHECK (origin IN ('upload', 's3', 'clipyyy', 'render', 'remoteFile'));

ALTER TABLE pipeline_steps
  DROP CONSTRAINT pipeline_steps_check,
  ADD CONSTRAINT pipeline_steps_result_consistency
    CHECK (
      (status = 'succeeded' AND accepted_result_ref IS NOT NULL)
      OR status IN ('queued', 'running')
      OR (status <> 'succeeded' AND accepted_result_ref IS NULL)
    );
