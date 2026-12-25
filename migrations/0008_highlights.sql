CREATE TABLE highlight_revisions (
  highlight_id text NOT NULL CHECK (length(highlight_id) > 0),
  revision integer NOT NULL CHECK (revision > 0),
  work_id text NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
  source_artifact_id text REFERENCES artifacts(id) ON DELETE RESTRICT,
  source_duration_ms integer NOT NULL CHECK (source_duration_ms > 0),
  start_ms integer NOT NULL CHECK (start_ms >= 0),
  punchline_ms integer,
  end_ms integer NOT NULL,
  lead_ms integer NOT NULL DEFAULT 0 CHECK (lead_ms >= 0),
  origin text NOT NULL CHECK (origin IN ('manual', 'import')),
  actor_id text NOT NULL CHECK (length(actor_id) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (highlight_id, revision),
  CHECK (start_ms < end_ms),
  CHECK (end_ms <= source_duration_ms),
  CHECK (punchline_ms IS NULL OR
         (punchline_ms > start_ms AND punchline_ms < end_ms))
);

CREATE INDEX highlight_revisions_work_latest_idx
  ON highlight_revisions (work_id, highlight_id, revision DESC);

CREATE INDEX highlight_revisions_source_idx
  ON highlight_revisions (source_artifact_id)
  WHERE source_artifact_id IS NOT NULL;
