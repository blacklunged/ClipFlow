BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'publications'
      AND column_name = 'published_at'
      AND data_type = 'timestamp with time zone'
  ) THEN
    RAISE EXCEPTION 'publications.published_at is missing';
  END IF;
END $$;

ROLLBACK;
