ALTER TABLE social_accounts
  ADD COLUMN channel_url text,
  ADD COLUMN current_campaign text,
  ADD CONSTRAINT social_accounts_channel_url_valid CHECK (
    channel_url IS NULL OR (
      char_length(channel_url) BETWEEN 1 AND 2048 AND
      channel_url ~ '^https?://' AND channel_url !~ '[[:cntrl:]]'
    )
  ),
  ADD CONSTRAINT social_accounts_current_campaign_valid CHECK (
    current_campaign IS NULL OR (
      char_length(current_campaign) BETWEEN 1 AND 200 AND
      btrim(current_campaign) <> '' AND current_campaign !~ '[[:cntrl:]]'
    )
  );

CREATE TABLE manual_publications (
  id text PRIMARY KEY,
  clip_version_id text NOT NULL REFERENCES clip_versions (id) ON DELETE RESTRICT,
  account_id text NOT NULL REFERENCES social_accounts (id) ON DELETE RESTRICT,
  published_url text NOT NULL,
  published_at timestamptz NOT NULL,
  title_snapshot text NOT NULL,
  campaign_snapshot text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT manual_publications_id_valid CHECK (
    char_length(id) BETWEEN 1 AND 128 AND id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT manual_publications_url_valid CHECK (
    char_length(published_url) BETWEEN 1 AND 2048 AND
    published_url ~ '^https?://' AND published_url !~ '[[:cntrl:]]'
  ),
  CONSTRAINT manual_publications_title_valid CHECK (
    char_length(title_snapshot) BETWEEN 1 AND 512 AND btrim(title_snapshot) <> ''
  ),
  CONSTRAINT manual_publications_campaign_valid CHECK (
    campaign_snapshot IS NULL OR (
      char_length(campaign_snapshot) BETWEEN 1 AND 200 AND
      btrim(campaign_snapshot) <> '' AND campaign_snapshot !~ '[[:cntrl:]]'
    )
  ),
  CONSTRAINT manual_publications_actor_valid CHECK (
    char_length(created_by) BETWEEN 1 AND 128 AND created_by !~ '[[:cntrl:]]'
  )
);
CREATE INDEX manual_publications_account_date_idx
  ON manual_publications (account_id, published_at DESC, id DESC);
CREATE INDEX manual_publications_version_idx
  ON manual_publications (clip_version_id, published_at DESC, id DESC);
CREATE UNIQUE INDEX manual_publications_idempotency_unique
  ON manual_publications (clip_version_id, account_id, published_url);

ALTER TABLE clip_versions
  ADD CONSTRAINT clip_versions_media_removal_identity_unique
    UNIQUE (id, artifact_id, sha256);

CREATE TABLE clip_version_media_removals (
  version_id text PRIMARY KEY REFERENCES clip_versions (id) ON DELETE RESTRICT,
  artifact_id text NOT NULL REFERENCES artifacts (id) ON DELETE RESTRICT,
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  actor_id text NOT NULL CHECK (
    char_length(actor_id) BETWEEN 1 AND 128 AND actor_id !~ '[[:cntrl:]]'
  ),
  status text NOT NULL CHECK (status IN ('detached', 'pending', 'deleted')),
  removed_at timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL CHECK (reason IN ('shared_reference', 'final_object')),
  CONSTRAINT clip_version_media_removals_version_identity_fk
    FOREIGN KEY (version_id, artifact_id, sha256)
    REFERENCES clip_versions (id, artifact_id, sha256) ON DELETE RESTRICT,
  CONSTRAINT clip_version_media_removals_status_reason CHECK (
    (status = 'detached' AND reason = 'shared_reference') OR
    (status IN ('pending', 'deleted') AND reason = 'final_object')
  )
);

CREATE UNIQUE INDEX clip_version_media_removals_final_artifact_unique
  ON clip_version_media_removals (artifact_id)
  WHERE status IN ('pending', 'deleted');
