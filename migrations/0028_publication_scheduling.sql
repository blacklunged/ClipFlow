-- B05.05: durable upload scheduler, atomic quota reservation and schedule
-- claims. Source of truth stays in PostgreSQL. No secret is stored here.
--
-- One upload slot is reserved per publication before the provider is called.
-- Counter rows track usage per bucket so the project daily, project per-minute
-- and local channel daily limits are enforced atomically at reservation time,
-- not by a magic constant in application code.

CREATE TABLE publication_schedule_claims (
  publication_id text PRIMARY KEY REFERENCES publications (id) ON DELETE CASCADE,
  worker_id text NOT NULL,
  lease_until timestamptz NOT NULL,
  claimed_at timestamptz NOT NULL,
  CONSTRAINT publication_schedule_claims_worker_valid CHECK (
    char_length(worker_id) BETWEEN 1 AND 128 AND worker_id !~ '[[:cntrl:]]'
  )
);

CREATE INDEX publication_schedule_claims_lease_idx
  ON publication_schedule_claims (lease_until);

CREATE TABLE publication_quota_reservations (
  publication_id text PRIMARY KEY REFERENCES publications (id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES social_accounts (id) ON DELETE RESTRICT,
  quota_day date NOT NULL,
  minute_bucket timestamptz NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX publication_quota_reservations_account_idx
  ON publication_quota_reservations (account_id, quota_day);

CREATE TABLE publication_quota_counters (
  scope text NOT NULL,
  scope_key text NOT NULL,
  bucket text NOT NULL,
  used integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, scope_key, bucket),
  CONSTRAINT publication_quota_counters_scope_valid CHECK (
    scope IN ('project_day', 'project_minute', 'channel_day')
  ),
  CONSTRAINT publication_quota_counters_used_valid CHECK (used >= 0),
  CONSTRAINT publication_quota_counters_key_valid CHECK (
    char_length(scope_key) <= 128 AND scope_key !~ '[[:cntrl:]]'
  ),
  CONSTRAINT publication_quota_counters_bucket_valid CHECK (
    char_length(bucket) BETWEEN 1 AND 64 AND bucket !~ '[[:cntrl:]]'
  )
);
