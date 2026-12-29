CREATE TABLE workspace_runs (
  id text PRIMARY KEY,
  actor_id text NOT NULL,
  source_work_id text NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  source_artifact_id text NOT NULL REFERENCES artifacts(id),
  preset_work_id text NOT NULL REFERENCES works(id),
  preset_id text NOT NULL,
  preset_version integer NOT NULL CHECK (preset_version > 0),
  preset_snapshot jsonb NOT NULL,
  processing_snapshot jsonb NOT NULL,
  settings jsonb NOT NULL,
  selection_run_id text REFERENCES pipeline_runs(id),
  selection_request_key text UNIQUE,
  auto_render boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('recognizing', 'selecting', 'ready', 'rendering', 'completed', 'failed', 'stopped')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(preset_snapshot) = 'object'),
  CHECK (jsonb_typeof(processing_snapshot) = 'object'),
  CHECK (jsonb_typeof(settings) = 'object')
);

CREATE INDEX workspace_runs_actor_created_idx
  ON workspace_runs (actor_id, created_at DESC, id DESC);

CREATE INDEX workspace_runs_selection_idx
  ON workspace_runs (selection_run_id)
  WHERE selection_run_id IS NOT NULL;

CREATE TABLE workspace_run_scenes (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES workspace_runs(id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  source_highlight_id text,
  source_highlight_revision integer,
  start_ms integer NOT NULL CHECK (start_ms >= 0),
  end_ms integer NOT NULL CHECK (end_ms > start_ms),
  title text,
  selected boolean NOT NULL DEFAULT true,
  overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL CHECK (status IN ('selected', 'queued', 'rendering', 'completed', 'failed', 'stopped')),
  render_run_id text REFERENCES pipeline_runs(id),
  clip_version_id text REFERENCES clip_versions(id),
  render_generation integer NOT NULL DEFAULT 0 CHECK (render_generation >= 0),
  artifact_id text REFERENCES artifacts(id),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, ordinal),
  UNIQUE (run_id, source_highlight_id),
  CHECK ((source_highlight_id IS NULL) = (source_highlight_revision IS NULL)),
  CHECK (source_highlight_revision IS NULL OR source_highlight_revision > 0),
  CHECK (jsonb_typeof(overrides) = 'object')
);

CREATE INDEX workspace_run_scenes_run_idx
  ON workspace_run_scenes (run_id, ordinal);

CREATE INDEX workspace_run_scenes_render_idx
  ON workspace_run_scenes (render_run_id)
  WHERE render_run_id IS NOT NULL;
