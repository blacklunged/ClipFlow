-- B02 durable catalog: Artifact tags, immutable RenderPreset versions and
-- idempotent RenderBatch snapshots. Processing presets stay in code because
-- their closed types and version semantics are part of the application build.

CREATE TABLE artifact_tags (
  work_id text NOT NULL REFERENCES works (id) ON DELETE RESTRICT,
  artifact_id text NOT NULL REFERENCES artifacts (id) ON DELETE RESTRICT,
  namespace text NOT NULL,
  value text NOT NULL,
  source text NOT NULL,
  confidence double precision,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (work_id, artifact_id, namespace, value),
  CONSTRAINT artifact_tags_namespace_valid CHECK (
    namespace ~ '^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$'
  ),
  CONSTRAINT artifact_tags_value_valid CHECK (
    char_length(value) BETWEEN 1 AND 128 AND value !~ '[[:cntrl:]]'
  ),
  CONSTRAINT artifact_tags_source_valid CHECK (
    source IN ('operator', 'model', 'rule', 'import')
  ),
  CONSTRAINT artifact_tags_confidence_valid CHECK (
    confidence IS NULL OR (confidence >= 0 AND confidence <= 1)
  ),
  CONSTRAINT artifact_tags_model_confidence CHECK (
    source <> 'model' OR confidence IS NOT NULL
  ),
  CONSTRAINT artifact_tags_creator_valid CHECK (
    char_length(created_by) BETWEEN 1 AND 128 AND created_by !~ '[[:cntrl:]]'
  )
);

CREATE INDEX artifact_tags_work_artifact_idx
  ON artifact_tags (work_id, artifact_id, namespace, value);

CREATE TABLE render_presets (
  work_id text NOT NULL REFERENCES works (id) ON DELETE RESTRICT,
  preset_id text NOT NULL,
  version integer NOT NULL,
  actor_id text NOT NULL,
  fingerprint char(64) NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (work_id, preset_id, version),
  CONSTRAINT render_presets_id_valid CHECK (
    char_length(preset_id) BETWEEN 1 AND 128 AND preset_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT render_presets_version_positive CHECK (version > 0),
  CONSTRAINT render_presets_actor_valid CHECK (
    char_length(actor_id) BETWEEN 1 AND 128 AND actor_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT render_presets_fingerprint_valid CHECK (
    fingerprint ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT render_presets_snapshot_object CHECK (
    jsonb_typeof(snapshot) = 'object'
  ),
  CONSTRAINT render_presets_snapshot_id CHECK (
    snapshot->>'id' = preset_id AND (snapshot->>'version')::integer = version
  )
);

CREATE INDEX render_presets_work_latest_idx
  ON render_presets (work_id, preset_id, version DESC);

CREATE TABLE render_batches (
  id text PRIMARY KEY,
  work_id text NOT NULL REFERENCES works (id) ON DELETE RESTRICT,
  actor_id text NOT NULL,
  preset_id text NOT NULL,
  preset_version integer NOT NULL,
  preset_fingerprint char(64) NOT NULL,
  fingerprint char(64) NOT NULL,
  cost_limit_micros bigint,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT render_batches_preset_fk
    FOREIGN KEY (work_id, preset_id, preset_version)
    REFERENCES render_presets (work_id, preset_id, version)
    ON DELETE RESTRICT,
  CONSTRAINT render_batches_id_valid CHECK (
    char_length(id) BETWEEN 1 AND 128 AND id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT render_batches_actor_valid CHECK (
    char_length(actor_id) BETWEEN 1 AND 128 AND actor_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT render_batches_fingerprint_valid CHECK (
    fingerprint ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT render_batches_preset_fingerprint_valid CHECK (
    preset_fingerprint ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT render_batches_cost_valid CHECK (
    cost_limit_micros IS NULL OR cost_limit_micros >= 0
  ),
  CONSTRAINT render_batches_snapshot_object CHECK (
    jsonb_typeof(snapshot) = 'object'
  ),
  CONSTRAINT render_batches_work_fingerprint_unique UNIQUE (work_id, fingerprint)
);

CREATE TABLE render_batch_items (
  batch_id text NOT NULL REFERENCES render_batches (id) ON DELETE RESTRICT,
  artifact_id text NOT NULL REFERENCES artifacts (id) ON DELETE RESTRICT,
  sha256 char(64) NOT NULL,
  role text NOT NULL,
  request_key char(64) NOT NULL,
  PRIMARY KEY (batch_id, role, artifact_id),
  CONSTRAINT render_batch_items_sha_valid CHECK (
    sha256 ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT render_batch_items_role_valid CHECK (
    role IN ('source', 'background', 'banner', 'insert', 'music')
  ),
  CONSTRAINT render_batch_items_request_key_valid CHECK (
    request_key ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT render_batch_items_request_unique UNIQUE (batch_id, request_key)
);

CREATE FUNCTION reject_catalog_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'catalog history rows are immutable';
END;
$$;

CREATE TRIGGER render_presets_immutable
BEFORE UPDATE OR DELETE ON render_presets
FOR EACH ROW EXECUTE FUNCTION reject_catalog_history_mutation();

CREATE TRIGGER render_batches_immutable
BEFORE UPDATE OR DELETE ON render_batches
FOR EACH ROW EXECUTE FUNCTION reject_catalog_history_mutation();

CREATE TRIGGER render_batch_items_immutable
BEFORE UPDATE OR DELETE ON render_batch_items
FOR EACH ROW EXECUTE FUNCTION reject_catalog_history_mutation();
