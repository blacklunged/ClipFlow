ALTER TABLE workspace_runs
  ADD COLUMN recognition_run_id text REFERENCES pipeline_runs(id) ON DELETE RESTRICT,
  ADD COLUMN recognition_generation integer NOT NULL DEFAULT 1
    CHECK (recognition_generation > 0),
  ADD COLUMN recognition_error_code text;

CREATE INDEX workspace_runs_recognition_idx
  ON workspace_runs (created_at, id) WHERE status = 'recognizing';
