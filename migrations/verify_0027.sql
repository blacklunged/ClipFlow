BEGIN;

DO $$
DECLARE
  definition text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition
  FROM pg_constraint
  WHERE conrelid = 'clip_versions'::regclass
    AND conname = 'clip_versions_provenance_check';
  IF definition IS NULL OR definition NOT LIKE '%direct%' THEN
    RAISE EXCEPTION 'direct provenance was not accepted by clip_versions';
  END IF;
END $$;

ROLLBACK;
