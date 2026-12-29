-- Direct pass-through versions reuse an accepted Artifact without claiming that
-- a render or clipyyy produced new bytes.
ALTER TABLE clip_versions
  DROP CONSTRAINT clip_versions_provenance_check;

ALTER TABLE clip_versions
  ADD CONSTRAINT clip_versions_provenance_check
  CHECK (
    provenance ? 'kind' AND
    provenance->>'kind' IN ('external', 'render', 'clipyyy', 'direct')
  );
