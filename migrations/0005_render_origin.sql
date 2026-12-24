ALTER TABLE work_artifacts
  DROP CONSTRAINT work_artifacts_origin_check,
  ADD CONSTRAINT work_artifacts_origin_valid
    CHECK (origin IN ('upload', 's3', 'clipyyy', 'render'));
