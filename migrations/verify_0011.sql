BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('work-previews-verify', 'operator-1', 'Preview verification');

INSERT INTO artifacts
  (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
VALUES
  ('source-previews-verify', 'video', 1, 'verify/source.mp4',
   repeat('a', 64), 1024, 'video/mp4', 'accepted');

INSERT INTO media_previews
  (id, work_id, source_artifact_id, source_sha256, kind, cache_key,
   storage_key, media_type, size_bytes, offset_ms, duration_ms, width, height,
   quality_profile, extractor_version, video_bitrate_kbps, audio_bitrate_kbps,
   has_audio, sha256, etag, state)
VALUES
  ('preview-verify', 'work-previews-verify', 'source-previews-verify',
   repeat('a', 64), 'source_window', repeat('b', 64),
   'previews/window.mp4', 'video/mp4', 4096, 1000, 5000, 640, 360,
   'source-window-360p', 'source-window-360p-v1', 400, 96, true,
   repeat('c', 64), '"' || repeat('c', 64) || '"', 'ready');

DO $$
BEGIN
  BEGIN
    INSERT INTO media_previews
      (id, work_id, source_artifact_id, source_sha256, kind, cache_key,
       storage_key, media_type, size_bytes, sha256, etag, state, extractor_version)
    VALUES
      ('preview-duplicate', 'work-previews-verify', 'source-previews-verify',
       repeat('a', 64), 'frame_index', repeat('b', 64),
       'previews/index.bin', 'application/octet-stream', 64,
       repeat('d', 64), 'unused', 'ready', 'v1');
    RAISE EXCEPTION 'Duplicate preview cache key was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO media_previews
      (id, work_id, source_artifact_id, source_sha256, kind, cache_key,
       storage_key, media_type, size_bytes, offset_ms, duration_ms, width, height,
       quality_profile, extractor_version, has_audio, sha256, etag, state)
    VALUES
      ('preview-invalid-window', 'work-previews-verify', 'source-previews-verify',
       repeat('a', 64), 'source_window', repeat('e', 64),
       'previews/invalid.mp4', 'video/mp4', 10, 1000, 0, 640, 360,
       'source-window-360p', 'v1', true, repeat('f', 64), 'unused', 'ready');
    RAISE EXCEPTION 'Invalid preview window metadata was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO media_previews
      (id, work_id, source_artifact_id, source_sha256, kind, cache_key,
       storage_key, media_type, size_bytes, sha256, etag, state, extractor_version)
    VALUES
      ('preview-invalid-source', 'work-previews-verify', 'source-previews-verify',
       'not-a-sha', 'frame_index', repeat('1', 64),
       'previews/invalid-index.bin', 'application/octet-stream', 64,
       repeat('2', 64), 'unused', 'ready', 'v1');
    RAISE EXCEPTION 'Invalid source checksum was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
