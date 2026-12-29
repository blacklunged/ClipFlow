BEGIN;

DO $$
BEGIN
  IF to_regclass('public.workspace_runs') IS NULL THEN
    RAISE EXCEPTION 'workspace_runs is missing';
  END IF;
  IF to_regclass('public.workspace_run_scenes') IS NULL THEN
    RAISE EXCEPTION 'workspace_run_scenes is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'workspace_runs'
      AND column_name = 'preset_snapshot' AND data_type = 'jsonb'
  ) THEN
    RAISE EXCEPTION 'workspace_runs.preset_snapshot is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'workspace_run_scenes'
      AND column_name = 'render_generation' AND data_type = 'integer'
  ) THEN
    RAISE EXCEPTION 'workspace_run_scenes.render_generation is missing';
  END IF;
END $$;

ROLLBACK;
