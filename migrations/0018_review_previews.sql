CREATE TABLE review_previews (
  version_id text NOT NULL,
  actor_id text NOT NULL,
  report_id text NOT NULL,
  sha256 char(64) NOT NULL,
  preview_id uuid NOT NULL UNIQUE,
  PRIMARY KEY (version_id, actor_id),
  FOREIGN KEY (version_id, report_id, sha256) REFERENCES clip_versions(id, report_id, sha256)
);
