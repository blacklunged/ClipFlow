BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('work-sources-verify', 'operator-1', 'Sources verification');

INSERT INTO sources
  (id, work_id, actor_id, input_kind, provider, adapter_version, status,
   role, url_fingerprint, host, request_key, request_fingerprint)
VALUES
  ('source-verify', 'work-sources-verify', 'operator-1', 'directFile',
   'https-direct', '1', 'queued', 'video', repeat('a', 64),
   'fixture.example', 'source-key', repeat('b', 64));

INSERT INTO source_url_credentials
  (id, source_id, source_revision, key_id, nonce, ciphertext,
   url_fingerprint, expires_at)
VALUES
  ('credential-verify', 'source-verify', 1, 'key-1', decode(repeat('01', 12), 'hex'),
   decode(repeat('02', 32), 'hex'), repeat('a', 64), now() + interval '1 hour');

DO $$
BEGIN
  BEGIN
    INSERT INTO sources
      (id, work_id, actor_id, input_kind, status, role, url_fingerprint,
       host, request_key, request_fingerprint)
    VALUES
      ('source-duplicate', 'work-sources-verify', 'operator-1', 'directFile',
       'queued', 'video', repeat('c', 64), 'fixture.example', 'source-key',
       repeat('d', 64));
    RAISE EXCEPTION 'Duplicate source request key was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO sources
      (id, work_id, actor_id, input_kind, provider, adapter_version, status,
       role, url_fingerprint, host, request_fingerprint)
    VALUES
      ('source-invalid', 'work-sources-verify', 'operator-1', 'unknown',
       'provider-without-version', NULL, 'needs_manual_upload', 'video',
       repeat('e', 64), 'fixture.example', repeat('f', 64));
    RAISE EXCEPTION 'Partial adapter identity was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO source_url_credentials
      (id, source_id, source_revision, key_id, nonce, ciphertext,
       url_fingerprint, expires_at)
    VALUES
      ('credential-duplicate', 'source-verify', 1, 'key-1',
       decode(repeat('01', 12), 'hex'), decode(repeat('02', 32), 'hex'),
       repeat('a', 64), now() + interval '1 hour');
    RAISE EXCEPTION 'Duplicate source credential revision was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
