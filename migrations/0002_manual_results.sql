CREATE TABLE manual_results (
  result_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  work_id text NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
  work_revision integer NOT NULL,
  kind text NOT NULL,
  schema_version integer NOT NULL CHECK (schema_version > 0),
  actor_id text NOT NULL,
  origin text NOT NULL CHECK (origin = 'manual'),
  input_refs jsonb NOT NULL,
  validation_status text NOT NULL CHECK (validation_status IN ('candidate', 'accepted', 'rejected')),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (result_id, revision),
  UNIQUE (work_id, work_revision, result_id),
  FOREIGN KEY (work_id, work_revision) REFERENCES work_revisions(work_id, revision)
);

CREATE INDEX manual_results_work_idx ON manual_results (work_id, work_revision);
