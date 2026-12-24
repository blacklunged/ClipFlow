CREATE TABLE work_artifacts (
  id text PRIMARY KEY,
  work_id text NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
  artifact_id text NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  role text NOT NULL CHECK (role IN ('video', 'audio', 'image', 'clip')),
  origin text NOT NULL CHECK (origin IN ('upload', 's3', 'clipyyy')),
  origin_ref text,
  filename text NOT NULL CHECK (length(filename) > 0),
  actor_id text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX work_artifacts_origin_ref_unique
  ON work_artifacts (work_id, origin, origin_ref)
  WHERE origin_ref IS NOT NULL;

CREATE INDEX work_artifacts_work_created_idx
  ON work_artifacts (work_id, created_at, id);
