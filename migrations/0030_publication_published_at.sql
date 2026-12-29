-- The upload response may say processing before the public video appears.
-- Metrics must use the actual transition to published, not the scheduled time.
ALTER TABLE publications
  ADD COLUMN published_at timestamptz;
