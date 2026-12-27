BEGIN;

INSERT INTO cost_entries
  (id, operation_id, kind, status, actor_id, currency,
   amount_micros, request_fingerprint)
VALUES
  ('legacy-cost-verify', 'legacy-operation-verify', 'actual', 'recorded',
   'operator-1', 'USD', 1, repeat('0', 64));

INSERT INTO budgets
  (id, scope, period_start, period_end, currency, limit_micros)
VALUES
  ('budget-verify', 'provider:openrouter',
   '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 'USD',
   9007199254740993);

INSERT INTO cost_entries
  (id, operation_id, kind, status, actor_id, currency,
   amount_micros, request_fingerprint, budget_id)
VALUES
  ('budget-reserve-verify', 'budget-operation-verify', 'reserve', 'active',
   'operator-1', 'USD', 2, repeat('1', 64), 'budget-verify'),
  ('budget-actual-verify', 'budget-operation-verify', 'actual', 'recorded',
   'operator-1', 'USD', 9007199254740990, repeat('2', 64), 'budget-verify'),
  ('budget-active-verify', 'budget-active-operation-verify', 'reserve',
   'active', 'operator-1', 'USD', 1, repeat('4', 64), 'budget-verify'),
  ('budget-release-verify', 'budget-release-operation-verify', 'reserve',
   'active', 'operator-1', 'USD', 500, repeat('3', 64), 'budget-verify');

UPDATE cost_entries
SET reserve_id = 'budget-reserve-verify'
WHERE id = 'budget-actual-verify';

UPDATE cost_entries
SET status = 'settled', closed_at = now(), updated_at = now()
WHERE id = 'budget-reserve-verify';

UPDATE cost_entries
SET status = 'released', closed_at = now(),
    release_actor_id = 'operator-1',
    release_reason = 'provider confirmed no charge',
    release_fingerprint = repeat('a', 64),
    release_evidence = '{}'::jsonb,
    release_metadata = '{}'::jsonb,
    updated_at = now()
WHERE id = 'budget-release-verify';

DO $$
DECLARE
  exact_limit bigint;
  exact_available bigint;
BEGIN
  SELECT limit_micros INTO exact_limit
  FROM budgets
  WHERE id = 'budget-verify';
  IF exact_limit <> 9007199254740993::bigint THEN
    RAISE EXCEPTION 'Exact budget limit was not preserved';
  END IF;

  SELECT limit_micros -
         coalesce(sum(amount_micros) FILTER (WHERE kind = 'actual'), 0) -
         coalesce(sum(amount_micros) FILTER (
           WHERE kind = 'reserve' AND status = 'active'
         ), 0)
  INTO exact_available
  FROM budgets
  JOIN cost_entries ON cost_entries.budget_id = budgets.id
  WHERE budgets.id = 'budget-verify'
  GROUP BY budgets.limit_micros;
  IF exact_available <> 2::bigint THEN
    RAISE EXCEPTION 'Active reserve or actual accounting is incorrect';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM cost_entries WHERE id = 'legacy-cost-verify'
  ) THEN
    RAISE EXCEPTION 'Existing cost entry was lost during budget migration';
  END IF;

  BEGIN
    INSERT INTO budgets
      (id, scope, period_start, period_end, currency, limit_micros)
    VALUES
      ('budget-duplicate-verify', 'provider:openrouter',
       '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 'USD', 1);
    RAISE EXCEPTION 'Duplicate scoped budget was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO budgets
      (id, scope, period_start, period_end, currency, limit_micros)
    VALUES
      ('budget-period-verify', 'provider:bad-period',
       '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 'USD', 1);
    RAISE EXCEPTION 'Empty budget period was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO budgets
      (id, scope, period_start, period_end, currency, limit_micros)
    VALUES
      ('budget-scope-verify', '   ',
       '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 'USD', 1);
    RAISE EXCEPTION 'Blank budget scope was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO budgets
      (id, scope, period_start, period_end, currency, limit_micros)
    VALUES
      ('budget-currency-verify', 'provider:bad-currency',
       '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 'usd', 1);
    RAISE EXCEPTION 'Lowercase budget currency was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO budgets
      (id, scope, period_start, period_end, currency, limit_micros)
    VALUES
      ('budget-negative-verify', 'provider:negative',
       '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 'USD', -1);
    RAISE EXCEPTION 'Negative budget limit was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    DELETE FROM budgets WHERE id = 'budget-verify';
    RAISE EXCEPTION 'Budget with linked costs was deleted';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL;
  END;
END $$;

ROLLBACK;
