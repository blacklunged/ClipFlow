BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('work-highlights-verify', 'operator-1', 'Highlights verification');

INSERT INTO highlight_revisions
  (highlight_id, revision, work_id, source_duration_ms, start_ms,
   punchline_ms, end_ms, lead_ms, origin, actor_id)
VALUES
  ('scene-verify', 1, 'work-highlights-verify', 180000, 120000, 140000,
   165000, 500, 'manual', 'operator-1');

DO $$
BEGIN
  BEGIN
    INSERT INTO highlight_revisions
      (highlight_id, revision, work_id, source_duration_ms, start_ms,
       punchline_ms, end_ms, lead_ms, origin, actor_id)
    VALUES
      ('scene-verify', 2, 'work-highlights-verify', 180000, 165000, NULL,
       165000, 0, 'manual', 'operator-1');
    RAISE EXCEPTION 'Invalid highlight range was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO highlight_revisions
      (highlight_id, revision, work_id, source_duration_ms, start_ms,
       punchline_ms, end_ms, lead_ms, origin, actor_id)
    VALUES
      ('scene-verify', 1, 'work-highlights-verify', 180000, 0, NULL,
       1000, 0, 'manual', 'operator-1');
    RAISE EXCEPTION 'Duplicate highlight revision was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
