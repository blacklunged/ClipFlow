-- B05.02: publication model for the official YouTube publication contour.
-- Source of truth for state is PostgreSQL. Credentials and OAuth secrets are
-- introduced separately (B05.03) and never stored here.

CREATE TABLE social_accounts (
  id text PRIMARY KEY,
  platform text NOT NULL,
  external_channel_id text NOT NULL,
  display_name text NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT social_accounts_id_valid CHECK (
    char_length(id) BETWEEN 1 AND 128 AND id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT social_accounts_platform_valid CHECK (
    platform IN ('youtube')
  ),
  CONSTRAINT social_accounts_external_channel_valid CHECK (
    char_length(external_channel_id) BETWEEN 1 AND 128 AND
    external_channel_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT social_accounts_display_name_valid CHECK (
    char_length(btrim(display_name)) BETWEEN 1 AND 200
  ),
  CONSTRAINT social_accounts_status_valid CHECK (
    status IN ('active', 'authorization_required', 'restricted', 'revoked')
  ),
  CONSTRAINT social_accounts_platform_channel_unique UNIQUE (platform, external_channel_id)
);

-- Manual, audited exception that allows one ClipVersion to be published to
-- more than one channel. It is written only by the explicit override command,
-- never by the ordinary scheduler or retry path.
CREATE TABLE publication_overrides (
  id text PRIMARY KEY,
  clip_version_id text NOT NULL REFERENCES clip_versions (id) ON DELETE RESTRICT,
  actor_id text NOT NULL,
  reason text NOT NULL,
  confirmed_risk boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT publication_overrides_id_valid CHECK (
    char_length(id) BETWEEN 1 AND 128 AND id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publication_overrides_actor_valid CHECK (
    char_length(actor_id) BETWEEN 1 AND 128 AND actor_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publication_overrides_reason_valid CHECK (
    char_length(reason) BETWEEN 1 AND 2000 AND
    btrim(reason) <> '' AND
    reason !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publication_overrides_risk_confirmed CHECK (confirmed_risk)
);

CREATE TABLE publication_override_channels (
  override_id text NOT NULL REFERENCES publication_overrides (id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES social_accounts (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (override_id, account_id)
);

CREATE TABLE publications (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES social_accounts (id) ON DELETE RESTRICT,
  clip_version_id text NOT NULL REFERENCES clip_versions (id) ON DELETE RESTRICT,
  override_id text,
  state text NOT NULL,
  scheduled_at timestamptz NOT NULL,
  publish_at timestamptz,
  timezone text NOT NULL,
  privacy_status text NOT NULL,
  self_declared_made_for_kids boolean NOT NULL,
  contains_synthetic_media boolean NOT NULL,
  notify_subscribers boolean NOT NULL DEFAULT true,
  title text NOT NULL,
  description text,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  category_id text,
  default_language text,
  default_audio_language text,
  external_video_id text,
  failure_code text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT publications_override_channel_fk
    FOREIGN KEY (override_id, account_id)
    REFERENCES publication_override_channels (override_id, account_id)
    ON DELETE RESTRICT,
  CONSTRAINT publications_id_valid CHECK (
    char_length(id) BETWEEN 1 AND 128 AND id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publications_state_valid CHECK (
    state IN (
      'scheduled', 'uploading', 'processing', 'published',
      'failed', 'reconcile_required', 'restricted'
    )
  ),
  CONSTRAINT publications_privacy_status_valid CHECK (
    privacy_status IN ('public', 'private', 'unlisted')
  ),
  CONSTRAINT publications_timezone_valid CHECK (
    char_length(timezone) BETWEEN 1 AND 64 AND timezone !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publications_title_valid CHECK (
    char_length(title) BETWEEN 1 AND 100 AND btrim(title) <> ''
  ),
  CONSTRAINT publications_tags_array CHECK (
    jsonb_typeof(tags) = 'array'
  ),
  CONSTRAINT publications_created_by_valid CHECK (
    char_length(created_by) BETWEEN 1 AND 128 AND created_by !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publications_failure_code_valid CHECK (
    failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{0,63}$'
  ),
  CONSTRAINT publications_external_video_valid CHECK (
    external_video_id IS NULL OR (
      char_length(external_video_id) BETWEEN 1 AND 64 AND
      external_video_id !~ '[[:cntrl:]]'
    )
  ),
  CONSTRAINT publications_published_external_video CHECK (
    state <> 'published' OR external_video_id IS NOT NULL
  ),
  CONSTRAINT publications_publish_at_after_schedule CHECK (
    publish_at IS NULL OR publish_at > scheduled_at
  )
);

-- One active or successful publication per (clip_version, account). Active is
-- schedule/upload/processing/reconcile; successful is published. Terminal
-- failures (failed/restricted) do not occupy the slot and may be retried on the
-- same row.
CREATE UNIQUE INDEX publications_active_pair_unique
  ON publications (clip_version_id, account_id)
  WHERE state IN (
    'scheduled', 'uploading', 'processing', 'published', 'reconcile_required'
  );

-- By default a ClipVersion publishes to a single channel. A second channel
-- requires an explicit override row; the ordinary conflict path never creates
-- one, so it hits this index and is reported as DUPLICATE_PUBLICATION.
CREATE UNIQUE INDEX publications_default_channel_unique
  ON publications (clip_version_id)
  WHERE override_id IS NULL
    AND state IN (
      'scheduled', 'uploading', 'processing', 'published', 'reconcile_required'
    );

CREATE INDEX publications_account_created_idx
  ON publications (account_id, created_at DESC, id DESC);

CREATE INDEX publications_due_idx
  ON publications (scheduled_at, id)
  WHERE state = 'scheduled';

-- Independent revision history of the schedule. Append-only.
CREATE TABLE publication_schedule_revisions (
  publication_id text NOT NULL REFERENCES publications (id) ON DELETE CASCADE,
  revision integer NOT NULL,
  scheduled_at timestamptz NOT NULL,
  publish_at timestamptz,
  timezone text NOT NULL,
  actor_id text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (publication_id, revision),
  CONSTRAINT publication_schedule_revisions_revision_positive CHECK (revision > 0),
  CONSTRAINT publication_schedule_revisions_timezone_valid CHECK (
    char_length(timezone) BETWEEN 1 AND 64 AND timezone !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publication_schedule_revisions_actor_valid CHECK (
    char_length(actor_id) BETWEEN 1 AND 128 AND actor_id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publication_schedule_revisions_reason_valid CHECK (
    reason IS NULL OR (
      char_length(reason) BETWEEN 1 AND 2000 AND
      btrim(reason) <> '' AND
      reason !~ '[[:cntrl:]]'
    )
  )
);

-- Numbered upload attempts for a publication. At most one attempt per
-- publication may be in progress.
CREATE TABLE publication_attempts (
  id text PRIMARY KEY,
  publication_id text NOT NULL REFERENCES publications (id) ON DELETE CASCADE,
  attempt_no integer NOT NULL,
  state text NOT NULL,
  worker_id text,
  lease_until timestamptz,
  heartbeat_at timestamptz,
  external_video_id text,
  failure_code text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT publication_attempts_id_valid CHECK (
    char_length(id) BETWEEN 1 AND 128 AND id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publication_attempts_number_positive CHECK (attempt_no > 0),
  CONSTRAINT publication_attempts_state_valid CHECK (
    state IN ('started', 'succeeded', 'failed', 'cancelled', 'reconcile_required')
  ),
  CONSTRAINT publication_attempts_worker_valid CHECK (
    worker_id IS NULL OR (
      char_length(worker_id) BETWEEN 1 AND 128 AND worker_id !~ '[[:cntrl:]]'
    )
  ),
  CONSTRAINT publication_attempts_failure_code_valid CHECK (
    failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{0,63}$'
  ),
  CONSTRAINT publication_attempts_state_fields CHECK (
    (state = 'started' AND worker_id IS NOT NULL AND lease_until IS NOT NULL AND finished_at IS NULL) OR
    (state <> 'started' AND finished_at IS NOT NULL)
  ),
  CONSTRAINT publication_attempts_number_unique UNIQUE (publication_id, attempt_no)
);

CREATE UNIQUE INDEX publication_attempts_one_active_unique
  ON publication_attempts (publication_id)
  WHERE state = 'started';

-- Append-only transition log. Secrets and resumable upload URIs must never be
-- written here.
CREATE TABLE publication_events (
  id text PRIMARY KEY,
  publication_id text NOT NULL REFERENCES publications (id) ON DELETE CASCADE,
  attempt_id text REFERENCES publication_attempts (id) ON DELETE SET NULL,
  event_type text NOT NULL,
  from_state text,
  to_state text,
  actor_id text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT publication_events_id_valid CHECK (
    char_length(id) BETWEEN 1 AND 128 AND id !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publication_events_type_valid CHECK (
    event_type ~ '^[a-z][a-z0-9_]{0,63}$'
  ),
  CONSTRAINT publication_events_actor_valid CHECK (
    actor_id IS NULL OR (
      char_length(actor_id) BETWEEN 1 AND 128 AND actor_id !~ '[[:cntrl:]]'
    )
  ),
  CONSTRAINT publication_events_payload_object CHECK (
    jsonb_typeof(payload) = 'object'
  ),
  CONSTRAINT publication_events_payload_no_secret CHECK (
    payload::text !~* '"(access_token|refresh_token|client_secret|authorization|upload_uri|uploadurl|sessionuri|code_verifier)"'
  )
);

CREATE INDEX publication_events_publication_created_idx
  ON publication_events (publication_id, created_at, id);

CREATE FUNCTION reject_publication_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'publication history rows are immutable';
END;
$$;

CREATE TRIGGER publication_schedule_revisions_immutable
BEFORE UPDATE OR DELETE ON publication_schedule_revisions
FOR EACH ROW EXECUTE FUNCTION reject_publication_history_mutation();

CREATE TRIGGER publication_events_immutable
BEFORE UPDATE OR DELETE ON publication_events
FOR EACH ROW EXECUTE FUNCTION reject_publication_history_mutation();
