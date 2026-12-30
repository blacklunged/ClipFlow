CREATE TABLE catalog_media_removals (
  artifact_id text PRIMARY KEY REFERENCES artifacts(id) ON DELETE RESTRICT,
  link_id text NOT NULL REFERENCES work_artifacts(id) ON DELETE RESTRICT,
  actor_id text NOT NULL CHECK (char_length(actor_id) BETWEEN 1 AND 128),
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('pending', 'deleted')),
  removed_at timestamptz NOT NULL DEFAULT now()
);

CREATE VIEW final_artifact_removals AS
  SELECT artifact_id, sha256, status FROM clip_version_media_removals
  WHERE status IN ('pending', 'deleted')
  UNION ALL
  SELECT artifact_id, sha256, status FROM catalog_media_removals;

CREATE OR REPLACE FUNCTION require_live_artifact(artifact text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF artifact IS NULL THEN
    RETURN;
  END IF;
  PERFORM id FROM artifacts WHERE id = artifact FOR KEY SHARE;
  IF EXISTS (
    SELECT 1 FROM final_artifact_removals WHERE artifact_id = artifact
  ) THEN
    RAISE EXCEPTION 'ARTIFACT_MEDIA_REMOVED' USING ERRCODE = '23514';
  END IF;
END;
$$;

CREATE TRIGGER workspace_runs_live_media
  BEFORE INSERT OR UPDATE OF source_artifact_id ON workspace_runs
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_column('source_artifact_id');

CREATE FUNCTION guard_workspace_media_configuration() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  configuration jsonb;
  artifact text;
BEGIN
  configuration := to_jsonb(NEW)->TG_ARGV[0];
  configuration := coalesce(configuration->'preset', configuration);
  FOR artifact IN
    SELECT DISTINCT ref->>'artifactId'
    FROM jsonb_array_elements(coalesce(configuration->'layers', '[]'::jsonb)) AS ref
    ORDER BY 1
  LOOP
    PERFORM require_live_artifact(artifact);
  END LOOP;
  PERFORM require_live_artifact(configuration->'audioMix'->'music'->>'artifactId');
  RETURN NEW;
END;
$$;

CREATE TRIGGER workspace_run_settings_live_media
  BEFORE INSERT OR UPDATE OF settings ON workspace_runs
  FOR EACH ROW EXECUTE FUNCTION guard_workspace_media_configuration('settings');

CREATE TRIGGER workspace_run_preset_live_media
  BEFORE INSERT OR UPDATE OF preset_snapshot ON workspace_runs
  FOR EACH ROW EXECUTE FUNCTION guard_workspace_media_configuration('preset_snapshot');

CREATE TRIGGER workspace_scene_overrides_live_media
  BEFORE INSERT OR UPDATE OF overrides ON workspace_run_scenes
  FOR EACH ROW EXECUTE FUNCTION guard_workspace_media_configuration('overrides');
