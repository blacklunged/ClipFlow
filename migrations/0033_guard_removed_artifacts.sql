-- Serialize creation of a new reference with placement of a final removal marker.
CREATE FUNCTION require_live_artifact(artifact text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF artifact IS NULL THEN
    RETURN;
  END IF;
  PERFORM id FROM artifacts WHERE id = artifact FOR KEY SHARE;
  IF EXISTS (
    SELECT 1 FROM clip_version_media_removals
    WHERE artifact_id = artifact AND status IN ('pending', 'deleted')
  ) THEN
    RAISE EXCEPTION 'ARTIFACT_MEDIA_REMOVED' USING ERRCODE = '23514';
  END IF;
END;
$$;

CREATE FUNCTION guard_live_artifact_column() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM require_live_artifact(to_jsonb(NEW)->>TG_ARGV[0]);
  RETURN NEW;
END;
$$;

CREATE TRIGGER work_artifacts_live_media
  BEFORE INSERT OR UPDATE OF artifact_id ON work_artifacts
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_column('artifact_id');

CREATE TRIGGER clip_versions_live_media
  BEFORE INSERT ON clip_versions
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_column('artifact_id');

CREATE TRIGGER sources_live_media
  BEFORE INSERT OR UPDATE OF artifact_id ON sources
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_column('artifact_id');

CREATE TRIGGER upload_sessions_live_media
  BEFORE INSERT OR UPDATE OF artifact_id ON upload_sessions
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_column('artifact_id');

CREATE TRIGGER media_previews_live_media
  BEFORE INSERT OR UPDATE OF source_artifact_id ON media_previews
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_column('source_artifact_id');

CREATE TRIGGER render_batch_items_live_media
  BEFORE INSERT OR UPDATE OF artifact_id ON render_batch_items
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_column('artifact_id');

CREATE TRIGGER remote_imports_live_media
  BEFORE INSERT OR UPDATE OF artifact_id ON remote_imports
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_column('artifact_id');

CREATE TRIGGER artifact_storage_pointer_live_media
  BEFORE UPDATE OF storage_key, storage_backend, storage_version ON artifacts
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_column('id');

CREATE FUNCTION guard_live_artifact_refs() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  artifact text;
BEGIN
  FOR artifact IN
    SELECT DISTINCT ref->>'id'
    FROM jsonb_array_elements(NEW.input_refs) AS ref
    WHERE ref ? 'id'
    ORDER BY 1
  LOOP
    PERFORM require_live_artifact(artifact);
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER pipeline_steps_live_media
  BEFORE INSERT OR UPDATE OF input_refs ON pipeline_steps
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_refs();

CREATE TRIGGER manual_results_live_media
  BEFORE INSERT OR UPDATE OF input_refs ON manual_results
  FOR EACH ROW EXECUTE FUNCTION guard_live_artifact_refs();

CREATE FUNCTION guard_preset_live_artifacts() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  artifact text;
BEGIN
  FOR artifact IN
    SELECT DISTINCT ref->>'artifactId'
    FROM jsonb_array_elements(NEW.snapshot->'preset'->'layers') AS ref
    ORDER BY 1
  LOOP
    PERFORM require_live_artifact(artifact);
  END LOOP;
  PERFORM require_live_artifact(NEW.snapshot->'preset'->'audioMix'->'music'->>'artifactId');
  RETURN NEW;
END;
$$;

CREATE TRIGGER render_presets_live_media
  BEFORE INSERT OR UPDATE OF snapshot ON render_presets
  FOR EACH ROW EXECUTE FUNCTION guard_preset_live_artifacts();
