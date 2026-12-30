BEGIN;

DO $$
DECLARE
  removal_view text;
BEGIN
  IF to_regclass('public.catalog_media_removals') IS NULL THEN
    RAISE EXCEPTION 'catalog_media_removals is missing';
  END IF;
  IF to_regclass('public.final_artifact_removals') IS NULL THEN
    RAISE EXCEPTION 'final_artifact_removals is missing';
  END IF;

  SELECT lower(pg_get_viewdef('public.final_artifact_removals'::regclass, true))
    INTO removal_view;
  IF position('clip_version_media_removals' IN removal_view) = 0 OR
     position('catalog_media_removals' IN removal_view) = 0 THEN
    RAISE EXCEPTION 'final_artifact_removals does not combine both removal sources';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.workspace_runs'::regclass
      AND tgname = 'workspace_runs_live_media'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'workspace_runs_live_media trigger is missing';
  END IF;
END;
$$;

ROLLBACK;
