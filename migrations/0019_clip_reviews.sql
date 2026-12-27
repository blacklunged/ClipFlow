ALTER TABLE clip_versions
  ADD CONSTRAINT clip_versions_review_identity_unique
  UNIQUE (id, artifact_id, revision, sha256);

ALTER TABLE review_previews
  ADD CONSTRAINT review_previews_review_identity_unique
  UNIQUE (preview_id, version_id, actor_id, sha256);

CREATE TABLE clip_reviews (
  id uuid PRIMARY KEY,
  version_id text NOT NULL,
  artifact_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  actor_id text NOT NULL CHECK (
    char_length(actor_id) BETWEEN 1 AND 128 AND actor_id !~ '[[:cntrl:]]'
  ),
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reason text,
  preview_id uuid,
  decided_at timestamptz NOT NULL DEFAULT now(),
  snapshot jsonb NOT NULL CHECK (
    jsonb_typeof(snapshot) = 'object' AND
    snapshot ? 'version' AND snapshot ? 'provenance' AND
    snapshot ? 'render' AND snapshot ? 'captions' AND
    jsonb_typeof(snapshot->'version') = 'object' AND
    jsonb_typeof(snapshot->'provenance') = 'object' AND
    jsonb_typeof(snapshot->'render') = 'object' AND
    (snapshot->'captions' IS NULL OR snapshot->'captions' = 'null'::jsonb OR
     jsonb_typeof(snapshot->'captions') = 'object')
  ),
  CONSTRAINT clip_reviews_version_unique UNIQUE (version_id),
  CONSTRAINT clip_reviews_version_file_fk
    FOREIGN KEY (version_id, artifact_id, revision, sha256)
    REFERENCES clip_versions (id, artifact_id, revision, sha256)
    ON DELETE RESTRICT,
  CONSTRAINT clip_reviews_preview_fk
    FOREIGN KEY (preview_id, version_id, actor_id, sha256)
    REFERENCES review_previews (preview_id, version_id, actor_id, sha256)
    ON DELETE RESTRICT,
  CONSTRAINT clip_reviews_reason_valid CHECK (
    reason IS NULL OR (
      char_length(reason) <= 2000 AND
      reason !~ '[[:cntrl:]]' AND
      btrim(reason) <> ''
    )
  ),
  CONSTRAINT clip_reviews_decision_reason CHECK (
    decision = 'approved' OR reason IS NOT NULL
  ),
  CONSTRAINT clip_reviews_approved_qc CHECK (
    decision <> 'approved' OR
    coalesce(snapshot #>> '{version,quality,passed}', 'false') = 'true'
  ),
  CONSTRAINT clip_reviews_snapshot_no_storage_key CHECK (
    snapshot::text !~* '"(storageKey|storage_key)"'
  )
);

CREATE FUNCTION reject_clip_review_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'clip_reviews rows are immutable';
END;
$$;

CREATE TRIGGER clip_reviews_immutable
BEFORE UPDATE OR DELETE ON clip_reviews
FOR EACH ROW EXECUTE FUNCTION reject_clip_review_mutation();
