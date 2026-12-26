CREATE TABLE budgets (
  id text PRIMARY KEY,
  scope text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  currency char(3) NOT NULL,
  limit_micros bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT budgets_scope_period_currency_unique UNIQUE (
    scope, period_start, period_end, currency
  ),
  CONSTRAINT budgets_id_length CHECK (length(id) BETWEEN 1 AND 128),
  CONSTRAINT budgets_scope_valid CHECK (
    length(scope) BETWEEN 1 AND 128 AND
    length(btrim(scope)) > 0 AND
    scope !~ '[[:cntrl:]]'
  ),
  CONSTRAINT budgets_period_valid CHECK (period_start < period_end),
  CONSTRAINT budgets_currency_valid CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT budgets_limit_micros_range CHECK (
    limit_micros BETWEEN 0 AND 9223372036854775807
  )
);

ALTER TABLE cost_entries
  ADD COLUMN budget_id text REFERENCES budgets(id) ON DELETE RESTRICT;

ALTER TABLE cost_entries
  ADD CONSTRAINT cost_entries_budget_kind_valid CHECK (
    budget_id IS NULL OR kind IN ('reserve', 'actual')
  );

CREATE INDEX cost_entries_budget_usage_idx
  ON cost_entries (budget_id, kind, status)
  WHERE budget_id IS NOT NULL;
