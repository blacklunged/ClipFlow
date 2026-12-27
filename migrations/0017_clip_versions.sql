CREATE TABLE clip_versions (
  id text PRIMARY KEY,
  work_id text NOT NULL REFERENCES works(id),
  clip_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  link_id text NOT NULL UNIQUE REFERENCES work_artifacts(id),
  artifact_id text NOT NULL REFERENCES artifacts(id),
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  filename text NOT NULL,
  actor_id text NOT NULL,
  provenance jsonb NOT NULL CHECK (provenance ? 'kind' AND provenance->>'kind' IN ('external','render','clipyyy')),
  report_id text NOT NULL UNIQUE,
  quality jsonb NOT NULL CHECK (jsonb_typeof(quality->'passed') IS NOT DISTINCT FROM 'boolean'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (work_id, clip_id, revision),
  UNIQUE (id, report_id, sha256)
);
CREATE INDEX clip_versions_work_idx ON clip_versions(work_id, created_at DESC, id DESC);
