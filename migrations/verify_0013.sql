BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('work-extracted-audio-verify', 'operator-1', 'Extracted audio verification');

INSERT INTO artifacts
  (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
VALUES
  ('source-extracted-audio-verify', 'video', 1, 'verify/source.mp4',
   repeat('a', 64), 1024, 'video/mp4', 'accepted'),
  ('audio-extracted-audio-verify', 'audio', 1, 'verify/audio.wav',
   repeat('b', 64), 512, 'audio/wav', 'accepted');

INSERT INTO work_artifacts
  (id, work_id, artifact_id, role, origin, origin_ref, filename, actor_id, metadata)
VALUES
  ('link-extracted-audio-verify', 'work-extracted-audio-verify',
   'audio-extracted-audio-verify', 'audio', 'extractedAudio',
   'extracted-audio:verify', 'audio.wav', 'operator-1',
   '{"offsetMs":250,"paddingMs":250}'::jsonb);

INSERT INTO work_artifacts
  (id, work_id, artifact_id, role, origin, origin_ref, filename, actor_id)
VALUES
  ('link-remote-file-verify', 'work-extracted-audio-verify',
   'source-extracted-audio-verify', 'video', 'remoteFile',
   'remote-file:verify', 'source.mp4', 'operator-1');

DO $$
BEGIN
  BEGIN
    INSERT INTO work_artifacts
      (id, work_id, artifact_id, role, origin, filename, actor_id)
    VALUES
      ('link-invalid-origin-verify', 'work-extracted-audio-verify',
       'audio-extracted-audio-verify', 'audio', 'extractedAudio-invalid',
       'invalid.wav', 'operator-1');
    RAISE EXCEPTION 'Unknown artifact origin was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
