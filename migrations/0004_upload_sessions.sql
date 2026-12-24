CREATE TABLE upload_sessions (
  id text PRIMARY KEY,
  work_id text NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
  actor_id text NOT NULL,
  filename text NOT NULL CHECK (length(filename) > 0),
  role text NOT NULL CHECK (role IN ('video', 'audio', 'image')),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  chunk_size_bytes integer NOT NULL CHECK (chunk_size_bytes > 0),
  status text NOT NULL CHECK (status IN ('uploading', 'completed')),
  artifact_id text REFERENCES artifacts(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'uploading' AND artifact_id IS NULL) OR
         (status = 'completed' AND artifact_id IS NOT NULL))
);

CREATE INDEX upload_sessions_work_idx
  ON upload_sessions (work_id, actor_id, created_at, id);

CREATE TABLE upload_chunks (
  session_id text NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  offset_bytes bigint NOT NULL CHECK (offset_bytes >= 0),
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, chunk_index)
);
