ALTER TABLE manual_results DROP CONSTRAINT manual_results_origin_check;
ALTER TABLE manual_results ADD CONSTRAINT manual_results_origin_check
  CHECK (origin = 'manual' OR (origin = 'automatic' AND kind = 'transcript'));

CREATE TABLE transcript_cache_chunks (
  work_id text NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  cache_key char(64) NOT NULL CHECK (cache_key ~ '^[0-9a-f]{64}$'),
  start_ms bigint NOT NULL CHECK (start_ms >= 0),
  end_ms bigint NOT NULL CHECK (end_ms > start_ms),
  audio_sha256 char(64) NOT NULL CHECK (audio_sha256 ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  PRIMARY KEY (work_id, cache_key, start_ms, end_ms)
);
