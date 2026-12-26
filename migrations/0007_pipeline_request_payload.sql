ALTER TABLE pipeline_runs
  ADD COLUMN request_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD CONSTRAINT pipeline_runs_request_payload_object
    CHECK (jsonb_typeof(request_payload) = 'object');
