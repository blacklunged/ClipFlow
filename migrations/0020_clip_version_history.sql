ALTER TABLE clip_versions
  ADD COLUMN snapshot_version integer NOT NULL DEFAULT 1
    CHECK (snapshot_version > 0),
  ADD COLUMN snapshot jsonb,
  ADD COLUMN input_fingerprint char(64),
  ADD COLUMN producer_step_id text;

UPDATE clip_versions
SET
  snapshot = jsonb_build_object(
    'version', jsonb_build_object(
      'id', id,
      'workId', work_id,
      'clipId', clip_id,
      'revision', revision,
      'linkId', link_id,
      'artifactId', artifact_id,
      'sha256', sha256::text,
      'sizeBytes', size_bytes,
      'filename', filename,
      'profile', NULL,
      'actorId', actor_id,
      'reportId', report_id,
      'quality', quality,
      'createdAt', to_char(
        created_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
      )
    ),
    'provenance', provenance,
    'render', '{}'::jsonb,
    'inputs', '[]'::jsonb,
    'captions', NULL
  ),
  input_fingerprint = encode(
    sha256(convert_to(
      jsonb_build_object(
        'snapshotVersion', 1,
        'clipId', NULL,
        'producerStepId', NULL,
        'file', jsonb_build_object(
          'linkId', link_id,
          'artifactId', artifact_id,
          'sha256', sha256::text,
          'sizeBytes', size_bytes,
          'filename', filename,
          'profile', NULL
        ),
        'provenance', provenance,
        'render', '{}'::jsonb,
        'inputs', '[]'::jsonb,
        'captions', NULL
      )::text,
      'UTF8'
    )),
    'hex'
  );

ALTER TABLE clip_versions
  ALTER COLUMN snapshot SET NOT NULL,
  ALTER COLUMN input_fingerprint SET NOT NULL,
  ADD CONSTRAINT clip_versions_input_fingerprint_valid CHECK (
    input_fingerprint ~ '^[0-9a-f]{64}$'
  ),
  ADD CONSTRAINT clip_versions_producer_step_valid CHECK (
    producer_step_id IS NULL OR (
      char_length(btrim(producer_step_id)) BETWEEN 1 AND 200 AND
      producer_step_id !~ '[[:cntrl:]]' AND
      producer_step_id !~ '[/\\]'
    )
  ),
  ADD CONSTRAINT clip_versions_snapshot_shape CHECK (
    jsonb_typeof(snapshot) = 'object' AND
    snapshot ? 'version' AND snapshot ? 'provenance' AND
    snapshot ? 'render' AND snapshot ? 'inputs' AND snapshot ? 'captions' AND
    jsonb_typeof(snapshot->'version') = 'object' AND
    jsonb_typeof(snapshot->'provenance') = 'object' AND
    jsonb_typeof(snapshot->'render') = 'object' AND
    jsonb_typeof(snapshot->'inputs') = 'array' AND
    (jsonb_typeof(snapshot->'captions') = 'null' OR
     jsonb_typeof(snapshot->'captions') = 'object') AND
    snapshot->'version' ? 'profile' AND
    (jsonb_typeof(snapshot#>'{version,profile}') = 'string' OR
     jsonb_typeof(snapshot#>'{version,profile}') = 'null') AND
    snapshot->>'file' IS NULL
  ),
  ADD CONSTRAINT clip_versions_snapshot_identity CHECK (
    snapshot->'version'->>'id' = id AND
    snapshot->'version'->>'workId' = work_id AND
    snapshot->'version'->>'clipId' = clip_id AND
    (snapshot->'version'->>'revision')::integer = revision AND
    snapshot->'version'->>'linkId' = link_id AND
    snapshot->'version'->>'artifactId' = artifact_id AND
    snapshot->'version'->>'sha256' = sha256::text AND
    (snapshot->'version'->>'sizeBytes')::bigint = size_bytes AND
    snapshot->'version'->>'filename' = filename
  ),
  ADD CONSTRAINT clip_versions_snapshot_no_storage_key CHECK (
    snapshot::text !~* '"(storageKey|storage_key)"'
  );

CREATE UNIQUE INDEX clip_versions_producer_step_unique
  ON clip_versions (producer_step_id)
  WHERE producer_step_id IS NOT NULL;

CREATE FUNCTION reject_clip_version_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'clip_versions rows are immutable';
END;
$$;

CREATE TRIGGER clip_versions_immutable
BEFORE UPDATE OR DELETE ON clip_versions
FOR EACH ROW EXECUTE FUNCTION reject_clip_version_mutation();
