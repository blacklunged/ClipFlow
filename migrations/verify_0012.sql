BEGIN;

INSERT INTO works (id, owner_id, title)
VALUES ('work-costs-verify', 'operator-1', 'Costs verification');

INSERT INTO cost_entries
  (id, operation_id, kind, status, actor_id, work_id, currency,
   amount_micros, request_fingerprint, evidence, metadata)
VALUES
  ('estimate-verify', 'operation-verify', 'estimate', 'recorded',
   'operator-1', 'work-costs-verify', 'USD', 1234567,
   repeat('1', 64), '{"source":"provider-price"}'::jsonb,
   '{"model":"fixture-v1"}'::jsonb),
  ('reserve-verify', 'operation-verify', 'reserve', 'active',
   'operator-1', 'work-costs-verify', 'USD', 9007199254740993,
   repeat('2', 64), '{"source":"budget-hold"}'::jsonb,
   '{"attempt":1}'::jsonb),
  ('actual-verify', 'operation-verify', 'actual', 'recorded',
   'operator-1', 'work-costs-verify', 'USD', 9007199254740992,
   repeat('3', 64), '{"source":"provider-invoice"}'::jsonb,
   '{"invoiceId":"invoice-1"}'::jsonb);

UPDATE cost_entries
SET reserve_id = 'reserve-verify'
WHERE id = 'actual-verify';

UPDATE cost_entries
SET status = 'settled', closed_at = now(), updated_at = now()
WHERE id = 'reserve-verify';

INSERT INTO cost_entries
  (id, operation_id, kind, status, actor_id, work_id, currency,
   amount_micros, request_fingerprint)
VALUES
  ('reserve-release-verify', 'operation-release-verify', 'reserve', 'active',
   'operator-1', 'work-costs-verify', 'RUB', 250000, repeat('4', 64));

DO $$
DECLARE
  exact_amount bigint;
  operation_rows integer;
BEGIN
  SELECT amount_micros INTO exact_amount
  FROM cost_entries
  WHERE id = 'reserve-verify';
  IF exact_amount <> 9007199254740993::bigint THEN
    RAISE EXCEPTION 'Exact cost amount was not preserved';
  END IF;

  SELECT count(*) INTO operation_rows
  FROM cost_entries
  WHERE operation_id = 'operation-verify';
  IF operation_rows <> 3 THEN
    RAISE EXCEPTION 'Estimate, reserve and actual were not distinct';
  END IF;

  BEGIN
    INSERT INTO cost_entries
      (id, operation_id, kind, status, actor_id, currency,
       amount_micros, request_fingerprint)
    VALUES
      ('duplicate-kind-verify', 'operation-verify', 'actual', 'recorded',
       'operator-1', 'USD', 1, repeat('5', 64));
    RAISE EXCEPTION 'Duplicate operation kind was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO cost_entries
      (id, operation_id, kind, status, actor_id, currency,
       amount_micros, request_fingerprint, reserve_id)
    VALUES
      ('second-actual-verify', 'operation-second-actual', 'actual', 'recorded',
       'operator-1', 'USD', 1, repeat('6', 64), 'reserve-verify');
    RAISE EXCEPTION 'Second settlement for one reserve was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO cost_entries
      (id, operation_id, kind, status, actor_id, currency,
       amount_micros, request_fingerprint)
    VALUES
      ('negative-verify', 'operation-negative', 'estimate', 'recorded',
       'operator-1', 'USD', -1, repeat('7', 64));
    RAISE EXCEPTION 'Negative cost was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO cost_entries
      (id, operation_id, kind, status, actor_id, currency,
       amount_micros, request_fingerprint)
    VALUES
      ('lower-currency-verify', 'operation-lower', 'estimate', 'recorded',
       'operator-1', 'usd', 1, repeat('8', 64));
    RAISE EXCEPTION 'Lowercase currency was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO cost_entries
      (id, operation_id, kind, status, actor_id, currency,
       amount_micros, request_fingerprint, evidence)
    VALUES
      ('array-evidence-verify', 'operation-array', 'estimate', 'recorded',
       'operator-1', 'USD', 1, repeat('9', 64), '[]'::jsonb);
    RAISE EXCEPTION 'Non-object evidence was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE cost_entries
    SET status = 'released', closed_at = now()
    WHERE id = 'reserve-release-verify';
    RAISE EXCEPTION 'Release without evidence was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  UPDATE cost_entries
  SET status = 'released', closed_at = now(),
      release_actor_id = 'operator-1',
      release_reason = 'provider confirmed no charge',
      release_fingerprint = repeat('a', 64),
      release_evidence = '{"source":"provider-confirmation"}'::jsonb,
      release_metadata = '{}'::jsonb,
      updated_at = now()
  WHERE id = 'reserve-release-verify';

  IF NOT EXISTS (
    SELECT 1
    FROM cost_entries
    WHERE id = 'reserve-release-verify' AND status = 'released'
  ) THEN
    RAISE EXCEPTION 'Completed release was not stored';
  END IF;
END $$;

ROLLBACK;
