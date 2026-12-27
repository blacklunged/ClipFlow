CREATE TABLE media_previews (
  id text PRIMARY KEY CHECK (length(id) > 0),
  work_id text NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
  source_artifact_id text NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  source_sha256 char(64) NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
  kind text NOT NULL CHECK (kind IN ('frame_index', 'frame', 'thumbnail', 'source_window')),
  cache_key char(64) NOT NULL UNIQUE CHECK (cache_key ~ '^[a-f0-9]{64}$'),
  storage_key text NOT NULL UNIQUE CHECK (length(storage_key) > 0),
  media_type text NOT NULL CHECK (length(media_type) > 0),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  offset_ms integer CHECK (offset_ms IS NULL OR offset_ms >= 0),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms > 0),
  width integer CHECK (width IS NULL OR width > 0),
  height integer CHECK (height IS NULL OR height > 0),
  quality_profile text CHECK (quality_profile IS NULL OR length(quality_profile) > 0),
  extractor_version text NOT NULL CHECK (length(extractor_version) > 0),
  video_bitrate_kbps integer CHECK (video_bitrate_kbps IS NULL OR video_bitrate_kbps >= 0),
  audio_bitrate_kbps integer CHECK (audio_bitrate_kbps IS NULL OR audio_bitrate_kbps >= 0),
  has_audio boolean,
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  etag text NOT NULL CHECK (length(etag) > 0),
  state text NOT NULL CHECK (state IN ('building', 'ready', 'failed')),
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'source_window' OR (
    offset_ms IS NOT NULL AND duration_ms IS NOT NULL AND width IS NOT NULL AND
    height IS NOT NULL AND quality_profile IS NOT NULL AND has_audio IS NOT NULL
  )),
  CHECK (kind NOT IN ('frame', 'thumbnail') OR (
    offset_ms IS NOT NULL AND width IS NOT NULL AND height IS NOT NULL AND
    quality_profile IS NOT NULL
  )),
  CHECK (kind <> 'frame_index' OR (
    offset_ms IS NULL AND duration_ms IS NULL AND width IS NULL AND height IS NULL
  ))
);

CREATE INDEX media_previews_work_kind_created_idx
  ON media_previews (work_id, kind, created_at DESC, id);

CREATE INDEX media_previews_source_kind_idx
  ON media_previews (source_artifact_id, kind);

CREATE INDEX media_previews_expiry_idx
  ON media_previews (expires_at)
  WHERE expires_at IS NOT NULL;
