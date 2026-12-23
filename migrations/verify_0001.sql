BEGIN;

INSERT INTO works (id, owner_id, title) VALUES ('work-verify', 'operator-1', 'Original');
INSERT INTO work_revisions (work_id, revision, title, actor_id)
VALUES ('work-verify', 1, 'Original', 'operator-1');

UPDATE works SET title = 'Updated', current_revision = 2, updated_at = now()
WHERE id = 'work-verify' AND current_revision = 1;
INSERT INTO work_revisions (work_id, revision, title, actor_id)
VALUES ('work-verify', 2, 'Updated', 'operator-1');

INSERT INTO artifacts (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
VALUES ('artifact-verify', 'video', 1, 'verify/object.mp4', repeat('0', 64), 0, 'video/mp4', 'candidate');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM works WHERE id = 'work-verify' AND title = 'Updated' AND current_revision = 2
  ) OR NOT EXISTS (
    SELECT 1 FROM work_revisions WHERE work_id = 'work-verify' AND revision = 1 AND title = 'Original'
  ) THEN
    RAISE EXCEPTION 'Work update or history was lost';
  END IF;

  BEGIN
    INSERT INTO work_revisions (work_id, revision, title, actor_id)
    VALUES ('work-verify', 2, 'Duplicate', 'operator-1');
    RAISE EXCEPTION 'Duplicate revision was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO artifacts (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
    VALUES ('artifact-verify', 'video', 1, 'verify/other.mp4', repeat('0', 64), 0, 'video/mp4', 'candidate');
    RAISE EXCEPTION 'Duplicate artifact ID was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
