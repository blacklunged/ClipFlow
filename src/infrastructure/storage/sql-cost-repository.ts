import type { Sql } from 'postgres';
import {
  validateAmountMicros,
  validateCurrency,
} from '../../modules/costs/money.js';
import {
  BudgetConflictError,
  BudgetCurrencyMismatchError,
  BudgetLimitExceededError,
  BudgetNotFoundError,
  type Budget,
  type BudgetListFilter,
  type BudgetRecordResult,
  type BudgetUsage,
  CostCurrencyMismatchError,
  type CostEntry,
  CostIdempotencyConflictError,
  type CostJsonObject,
  type CostKind,
  type CostListFilter,
  type CostRecordResult,
  type CostReleaseResult,
  type CostRepository,
  CostReserveNotFoundError,
  CostReserveStateConflictError,
  type CostSettlementResult,
  type CostStatus,
  type CostUsage,
  CostValidationError,
  type NewBudget,
  type NewCostEntry,
  type ReleaseReserveRecord,
  type SettleReserveRecord,
} from '../../modules/costs/types.js';

type CostRow = {
  id: string;
  operationId: string;
  kind: CostKind;
  status: CostStatus;
  actorId: string;
  workId: string | null;
  pipelineAttemptId: string | null;
  budgetId: string | null;
  currency: string;
  amountMicros: string | number | bigint;
  requestFingerprint: string;
  evidence: CostJsonObject;
  metadata: CostJsonObject;
  reserveId: string | null;
  releaseActorId: string | null;
  releaseReason: string | null;
  releaseFingerprint: string | null;
  releaseEvidence: CostJsonObject | null;
  releaseMetadata: CostJsonObject | null;
  closedAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
};

type UsageRow = {
  currency: string;
  estimateMicros: string | number | bigint;
  activeReserveMicros: string | number | bigint;
  actualMicros: string | number | bigint;
};

type BudgetRow = {
  id: string;
  scope: string;
  periodStart: Date | string;
  periodEnd: Date | string;
  currency: string;
  limitMicros: string | number | bigint;
  createdAt: Date | string;
  updatedAt: Date | string;
};

type BudgetSpendRow = {
  actualMicros: string | number | bigint;
  activeReserveMicros: string | number | bigint;
};

const columns = (sql: Sql) => sql`
  id, operation_id as "operationId", kind, status,
  actor_id as "actorId", work_id as "workId",
  pipeline_attempt_id as "pipelineAttemptId", budget_id as "budgetId", currency,
  amount_micros as "amountMicros",
  request_fingerprint as "requestFingerprint", evidence, metadata,
  reserve_id as "reserveId", release_actor_id as "releaseActorId",
  release_reason as "releaseReason",
  release_fingerprint as "releaseFingerprint",
  release_evidence as "releaseEvidence",
  release_metadata as "releaseMetadata",
  closed_at as "closedAt", created_at as "createdAt",
  updated_at as "updatedAt"
`;

const budgetColumns = (sql: Sql) => sql`
  id, scope, period_start as "periodStart", period_end as "periodEnd",
  currency, limit_micros as "limitMicros", created_at as "createdAt",
  updated_at as "updatedAt"
`;

function isoDate(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function bigintValue(value: string | number | bigint): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && /^-?[0-9]+$/.test(value))
    return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value))
    return BigInt(value);
  throw new RangeError('stored bigint value is not exact');
}

function jsonObject(value: unknown): CostJsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('stored cost json value is not an object');
  return value as CostJsonObject;
}

function toEntry(row: CostRow): CostEntry {
  const release =
    row.releaseFingerprint === null
      ? null
      : {
          actorId: row.releaseActorId as string,
          reason: row.releaseReason as string,
          fingerprint: row.releaseFingerprint,
          evidence: jsonObject(row.releaseEvidence),
          metadata: jsonObject(row.releaseMetadata),
        };
  return {
    id: row.id,
    operationId: row.operationId,
    kind: row.kind,
    status: row.status,
    workId: row.workId,
    pipelineAttemptId: row.pipelineAttemptId,
    actorId: row.actorId,
    currency: row.currency,
    amountMicros: validateAmountMicros(bigintValue(row.amountMicros)),
    budgetId: row.budgetId,
    requestFingerprint: row.requestFingerprint,
    evidence: jsonObject(row.evidence),
    metadata: jsonObject(row.metadata),
    reserveId: row.reserveId,
    closedAt: row.closedAt === null ? null : isoDate(row.closedAt),
    release,
    createdAt: isoDate(row.createdAt),
    updatedAt: isoDate(row.updatedAt),
  };
}

function toBudget(row: BudgetRow): Budget {
  return {
    id: row.id,
    scope: row.scope,
    periodStart: isoDate(row.periodStart),
    periodEnd: isoDate(row.periodEnd),
    currency: validateCurrency(row.currency),
    limitMicros: validateAmountMicros(
      bigintValue(row.limitMicros),
      'limitMicros',
    ),
    createdAt: isoDate(row.createdAt),
    updatedAt: isoDate(row.updatedAt),
  };
}

function toBudgetUsage(
  budget: Budget,
  spend: BudgetSpendRow | undefined,
): BudgetUsage {
  const actualMicros = spend ? bigintValue(spend.actualMicros) : 0n;
  const activeReserveMicros = spend
    ? bigintValue(spend.activeReserveMicros)
    : 0n;
  return {
    budgetId: budget.id,
    scope: budget.scope,
    periodStart: budget.periodStart,
    periodEnd: budget.periodEnd,
    currency: budget.currency,
    limitMicros: budget.limitMicros,
    actualMicros,
    activeReserveMicros,
    availableMicros: budget.limitMicros - actualMicros - activeReserveMicros,
  };
}

export class SqlCostRepository implements CostRepository {
  constructor(private readonly sql: Sql) {}

  async createBudget(budget: NewBudget): Promise<BudgetRecordResult> {
    return this.sql.begin(async (transaction) => {
      const tx = transaction as unknown as Sql;
      const inserted = await tx<BudgetRow[]>`
        insert into budgets
          (id, scope, period_start, period_end, currency, limit_micros)
        values
          (${budget.id}, ${budget.scope}, ${budget.periodStart}::timestamptz,
           ${budget.periodEnd}::timestamptz, ${budget.currency},
           ${budget.limitMicros})
        on conflict do nothing
        returning ${budgetColumns(tx)}
      `;
      if (inserted[0]) return { budget: toBudget(inserted[0]), reused: false };

      const existingRows = await tx<BudgetRow[]>`
        select ${budgetColumns(tx)}
        from budgets
        where scope = ${budget.scope}
          and period_start = ${budget.periodStart}::timestamptz
          and period_end = ${budget.periodEnd}::timestamptz
          and currency = ${budget.currency}
        limit 1
      `;
      const existing = existingRows[0];
      if (!existing) throw new BudgetConflictError(budget.id);
      if (bigintValue(existing.limitMicros) !== budget.limitMicros)
        throw new BudgetConflictError(existing.id);
      return { budget: toBudget(existing), reused: true };
    });
  }

  async findBudgetById(id: string): Promise<Budget | undefined> {
    const rows = await this.sql<BudgetRow[]>`
      select ${budgetColumns(this.sql)}
      from budgets
      where id = ${id}
      limit 1
    `;
    return rows[0] ? toBudget(rows[0]) : undefined;
  }

  async listBudgets(filter: BudgetListFilter = {}): Promise<Budget[]> {
    const scope = filter.scope ?? null;
    const currency = filter.currency ?? null;
    const rows = await this.sql<BudgetRow[]>`
      select ${budgetColumns(this.sql)}
      from budgets
      where (${scope}::text is null or scope = ${scope})
        and (${currency}::text is null or currency = ${currency})
      order by period_start, scope, currency, id
    `;
    return rows.map(toBudget);
  }

  async getBudgetUsage(id: string): Promise<BudgetUsage | undefined> {
    const budget = await this.selectBudgetById(this.sql, id);
    if (!budget) return undefined;
    return toBudgetUsage(
      budget,
      await this.selectBudgetSpend(this.sql, budget.id),
    );
  }

  async record(entry: NewCostEntry): Promise<CostRecordResult> {
    if (entry.budgetId) return this.recordBudgeted(entry);
    const status: CostStatus = entry.kind === 'reserve' ? 'active' : 'recorded';
    const rows = await this.sql<CostRow[]>`
      insert into cost_entries
        (id, operation_id, kind, status, actor_id, work_id,
         pipeline_attempt_id, currency, amount_micros,
         request_fingerprint, evidence, metadata)
      values
        (${entry.id}, ${entry.operationId}, ${entry.kind}, ${status},
         ${entry.actorId}, ${entry.workId}, ${entry.pipelineAttemptId},
         ${entry.currency}, ${entry.amountMicros}, ${entry.requestFingerprint},
         ${this.sql.json(entry.evidence)}, ${this.sql.json(entry.metadata)})
      on conflict (operation_id, kind) do nothing
      returning ${columns(this.sql)}
    `;
    if (rows[0]) return { entry: toEntry(rows[0]), reused: false };

    const existing = await this.selectByOperation(
      this.sql,
      entry.operationId,
      entry.kind,
    );
    if (!existing) throw new Error('COST_RECORD_NOT_FOUND_AFTER_CONFLICT');
    if (existing.requestFingerprint !== entry.requestFingerprint)
      throw new CostIdempotencyConflictError(entry.operationId, entry.kind);
    return { entry: existing, reused: true };
  }

  async settleReserve(
    input: SettleReserveRecord,
  ): Promise<CostSettlementResult> {
    return this.sql.begin(async (transaction) => {
      const tx = transaction as unknown as Sql;
      const reserve = await this.selectByOperation(
        tx,
        input.reserveOperationId,
        'reserve',
        true,
      );
      if (!reserve)
        throw new CostReserveNotFoundError(input.reserveOperationId);
      if (
        input.actual.operationId !== reserve.operationId ||
        input.actual.kind !== 'actual'
      )
        throw new CostValidationError('actual');
      if (input.actual.currency !== reserve.currency)
        throw new CostCurrencyMismatchError(
          reserve.operationId,
          reserve.currency,
          input.actual.currency,
        );
      const reserveBudgetId = reserve.budgetId ?? null;
      if (
        input.expectedBudgetId !== undefined &&
        input.expectedBudgetId !== null &&
        input.expectedBudgetId !== reserveBudgetId
      )
        throw new CostIdempotencyConflictError(
          input.actual.operationId,
          input.actual.kind,
        );
      if (reserveBudgetId) {
        const budget = await this.selectBudgetById(tx, reserveBudgetId, true);
        if (!budget) throw new BudgetNotFoundError(reserveBudgetId);
      }

      const finishExisting = async (
        existing: CostEntry,
      ): Promise<CostSettlementResult> => {
        if (existing.requestFingerprint !== input.actual.requestFingerprint)
          throw new CostIdempotencyConflictError(
            input.actual.operationId,
            input.actual.kind,
          );
        if (reserve.status === 'released')
          throw new CostReserveStateConflictError(
            reserve.operationId,
            reserve.status,
          );
        if (reserve.status === 'settled') {
          if (existing.reserveId !== reserve.id)
            throw new CostReserveStateConflictError(
              reserve.operationId,
              reserve.status,
            );
          return { entry: existing, reserve, reused: true };
        }
        if (existing.reserveId !== null && existing.reserveId !== reserve.id)
          throw new CostReserveStateConflictError(
            reserve.operationId,
            reserve.status,
          );
        if (
          reserveBudgetId !== null &&
          existing.budgetId !== undefined &&
          existing.budgetId !== null &&
          existing.budgetId !== reserveBudgetId
        )
          throw new CostIdempotencyConflictError(
            input.actual.operationId,
            input.actual.kind,
          );

        let linked = existing;
        if (existing.reserveId === null) {
          const linkedRows = await tx<CostRow[]>`
            update cost_entries
            set reserve_id = ${reserve.id},
                budget_id = coalesce(budget_id, ${reserveBudgetId}::text),
                updated_at = now()
            where id = ${existing.id}
            returning ${columns(tx)}
          `;
          if (!linkedRows[0])
            throw new Error('COST_ACTUAL_NOT_FOUND_AFTER_LINK');
          linked = toEntry(linkedRows[0]);
        }

        const settledRows = await tx<CostRow[]>`
          update cost_entries
          set status = 'settled', closed_at = now(), updated_at = now()
          where id = ${reserve.id} and status = 'active'
          returning ${columns(tx)}
        `;
        if (!settledRows[0])
          throw new CostReserveStateConflictError(
            reserve.operationId,
            reserve.status,
          );
        return {
          entry: linked,
          reserve: toEntry(settledRows[0]),
          reused: false,
        };
      };

      const existing = await this.selectByOperation(
        tx,
        input.actual.operationId,
        'actual',
        true,
      );
      if (existing) return finishExisting(existing);
      if (reserve.status !== 'active')
        throw new CostReserveStateConflictError(
          reserve.operationId,
          reserve.status,
        );

      const insertedRows = await tx<CostRow[]>`
        insert into cost_entries
          (id, operation_id, kind, status, actor_id, work_id,
           pipeline_attempt_id, currency, amount_micros,
           request_fingerprint, evidence, metadata, reserve_id, budget_id)
        values
          (${input.actual.id}, ${input.actual.operationId}, 'actual',
           'recorded', ${input.actual.actorId}, ${input.actual.workId},
           ${input.actual.pipelineAttemptId}, ${input.actual.currency},
           ${input.actual.amountMicros}, ${input.actual.requestFingerprint},
           ${tx.json(input.actual.evidence)}, ${tx.json(input.actual.metadata)},
           ${reserve.id}, ${reserveBudgetId})
        on conflict (operation_id, kind) do nothing
        returning ${columns(tx)}
      `;
      if (!insertedRows[0]) {
        const raced = await this.selectByOperation(
          tx,
          input.actual.operationId,
          'actual',
          true,
        );
        if (!raced) throw new Error('COST_ACTUAL_NOT_FOUND_AFTER_CONFLICT');
        return finishExisting(raced);
      }

      const settledRows = await tx<CostRow[]>`
        update cost_entries
        set status = 'settled', closed_at = now(), updated_at = now()
        where id = ${reserve.id} and status = 'active'
        returning ${columns(tx)}
      `;
      if (!settledRows[0])
        throw new CostReserveStateConflictError(
          reserve.operationId,
          reserve.status,
        );
      return {
        entry: toEntry(insertedRows[0]),
        reserve: toEntry(settledRows[0]),
        reused: false,
      };
    });
  }

  async releaseReserve(
    input: ReleaseReserveRecord,
  ): Promise<CostReleaseResult> {
    return this.sql.begin(async (transaction) => {
      const tx = transaction as unknown as Sql;
      const reserve = await this.selectByOperation(
        tx,
        input.operationId,
        'reserve',
        true,
      );
      if (!reserve) throw new CostReserveNotFoundError(input.operationId);
      if (reserve.status === 'released') {
        if (reserve.release?.fingerprint !== input.releaseFingerprint)
          throw new CostIdempotencyConflictError(input.operationId, 'release');
        return { reserve, reused: true };
      }
      if (reserve.status !== 'active')
        throw new CostReserveStateConflictError(
          reserve.operationId,
          reserve.status,
        );
      const reserveBudgetId = reserve.budgetId ?? null;
      if (reserveBudgetId) {
        const budget = await this.selectBudgetById(tx, reserveBudgetId, true);
        if (!budget) throw new BudgetNotFoundError(reserveBudgetId);
      }

      const rows = await tx<CostRow[]>`
        update cost_entries
        set status = 'released', closed_at = now(),
            release_actor_id = ${input.actorId},
            release_reason = ${input.reason},
            release_fingerprint = ${input.releaseFingerprint},
            release_evidence = ${tx.json(input.evidence)},
            release_metadata = ${tx.json(input.metadata)},
            updated_at = now()
        where id = ${reserve.id} and status = 'active'
        returning ${columns(tx)}
      `;
      if (!rows[0])
        throw new CostReserveStateConflictError(
          reserve.operationId,
          reserve.status,
        );
      return { reserve: toEntry(rows[0]), reused: false };
    });
  }

  async findById(id: string): Promise<CostEntry | undefined> {
    const rows = await this.sql<CostRow[]>`
      select ${columns(this.sql)} from cost_entries where id = ${id} limit 1
    `;
    return rows[0] ? toEntry(rows[0]) : undefined;
  }

  async findByOperation(
    operationId: string,
    kind: CostKind,
  ): Promise<CostEntry | undefined> {
    return this.selectByOperation(this.sql, operationId, kind);
  }

  async list(filter: CostListFilter = {}): Promise<CostEntry[]> {
    const operationId = filter.operationId ?? null;
    const kind = filter.kind ?? null;
    const currency = filter.currency ?? null;
    const workId = filter.workId ?? null;
    const pipelineAttemptId = filter.pipelineAttemptId ?? null;
    const rows = await this.sql<CostRow[]>`
      select ${columns(this.sql)}
      from cost_entries
      where (${operationId}::text is null or operation_id = ${operationId})
        and (${kind}::text is null or kind = ${kind})
        and (${currency}::text is null or currency = ${currency})
        and (${workId}::text is null or work_id = ${workId})
        and (${pipelineAttemptId}::text is null or
             pipeline_attempt_id = ${pipelineAttemptId})
      order by created_at, id
    `;
    return rows.map(toEntry);
  }

  async getUsage(currency: string): Promise<CostUsage> {
    const validatedCurrency = validateCurrency(currency);
    const rows = await this.sql<UsageRow[]>`
      select currency,
             coalesce(sum(amount_micros) filter (where kind = 'estimate'), 0)::text
               as "estimateMicros",
             coalesce(sum(amount_micros) filter (
               where kind = 'reserve' and status = 'active'
             ), 0)::text as "activeReserveMicros",
             coalesce(sum(amount_micros) filter (where kind = 'actual'), 0)::text
               as "actualMicros"
      from cost_entries
      where currency = ${validatedCurrency}
      group by currency
    `;
    const row = rows[0];
    return {
      currency: validatedCurrency,
      estimateMicros: row ? bigintValue(row.estimateMicros) : 0n,
      activeReserveMicros: row ? bigintValue(row.activeReserveMicros) : 0n,
      actualMicros: row ? bigintValue(row.actualMicros) : 0n,
    };
  }

  private async recordBudgeted(entry: NewCostEntry): Promise<CostRecordResult> {
    if (!entry.budgetId) throw new CostValidationError('budgetId');
    const budgetId = entry.budgetId;
    return this.sql.begin(async (transaction) => {
      const tx = transaction as unknown as Sql;
      const existingBeforeLock = await this.selectByOperation(
        tx,
        entry.operationId,
        entry.kind,
      );
      if (existingBeforeLock)
        return this.reuseRecord(existingBeforeLock, entry);

      const budget = await this.selectBudgetById(tx, budgetId, true);
      if (!budget) throw new BudgetNotFoundError(budgetId);
      if (budget.currency !== entry.currency)
        throw new BudgetCurrencyMismatchError(
          budget.id,
          budget.currency,
          entry.currency,
        );

      const existingAfterLock = await this.selectByOperation(
        tx,
        entry.operationId,
        entry.kind,
      );
      if (existingAfterLock) return this.reuseRecord(existingAfterLock, entry);

      if (entry.kind === 'reserve') {
        const usage = toBudgetUsage(
          budget,
          await this.selectBudgetSpend(tx, budget.id),
        );
        if (entry.amountMicros > usage.availableMicros)
          throw new BudgetLimitExceededError(
            budget.id,
            budget.currency,
            budget.limitMicros,
            usage.actualMicros,
            usage.activeReserveMicros,
            entry.amountMicros,
            usage.availableMicros,
          );
      }

      const status: CostStatus =
        entry.kind === 'reserve' ? 'active' : 'recorded';
      const rows = await tx<CostRow[]>`
        insert into cost_entries
          (id, operation_id, kind, status, actor_id, work_id,
           pipeline_attempt_id, currency, amount_micros,
           request_fingerprint, evidence, metadata, budget_id)
        values
          (${entry.id}, ${entry.operationId}, ${entry.kind}, ${status},
           ${entry.actorId}, ${entry.workId}, ${entry.pipelineAttemptId},
           ${entry.currency}, ${entry.amountMicros},
           ${entry.requestFingerprint}, ${tx.json(entry.evidence)},
           ${tx.json(entry.metadata)}, ${budget.id})
        on conflict (operation_id, kind) do nothing
        returning ${columns(tx)}
      `;
      if (rows[0]) return { entry: toEntry(rows[0]), reused: false };

      const raced = await this.selectByOperation(
        tx,
        entry.operationId,
        entry.kind,
      );
      if (!raced) throw new Error('COST_RECORD_NOT_FOUND_AFTER_CONFLICT');
      return this.reuseRecord(raced, entry);
    });
  }

  private reuseRecord(
    existing: CostEntry,
    entry: NewCostEntry,
  ): CostRecordResult {
    if (existing.requestFingerprint !== entry.requestFingerprint)
      throw new CostIdempotencyConflictError(entry.operationId, entry.kind);
    return { entry: existing, reused: true };
  }

  private async selectBudgetById(
    sql: Sql,
    id: string,
    lock = false,
  ): Promise<Budget | undefined> {
    const lockClause = lock ? sql`for update` : sql``;
    const rows = await sql<BudgetRow[]>`
      select ${budgetColumns(sql)}
      from budgets
      where id = ${id}
      limit 1
      ${lockClause}
    `;
    return rows[0] ? toBudget(rows[0]) : undefined;
  }

  private async selectBudgetSpend(
    sql: Sql,
    budgetId: string,
  ): Promise<BudgetSpendRow> {
    const rows = await sql<BudgetSpendRow[]>`
      select
        coalesce(sum(amount_micros) filter (where kind = 'actual'), 0)::text
          as "actualMicros",
        coalesce(sum(amount_micros) filter (
          where kind = 'reserve' and status = 'active'
        ), 0)::text as "activeReserveMicros"
      from cost_entries
      where budget_id = ${budgetId}
    `;
    return rows[0] ?? { actualMicros: '0', activeReserveMicros: '0' };
  }

  async withCurrencyLock<T>(
    currency: string,
    work: (repository: CostRepository) => Promise<T>,
  ): Promise<T> {
    const validatedCurrency = validateCurrency(currency);
    return this.sql.begin(async (transaction) => {
      const tx = transaction as unknown as Sql;
      await tx`
        select pg_advisory_xact_lock(hashtextextended(${validatedCurrency}, 0::bigint))
      `;
      return work(new SqlCostRepository(tx));
    });
  }

  private async selectByOperation(
    sql: Sql,
    operationId: string,
    kind: CostKind,
    lock = false,
  ): Promise<CostEntry | undefined> {
    const lockClause = lock ? sql`for update` : sql``;
    const rows = await sql<CostRow[]>`
      select ${columns(sql)}
      from cost_entries
      where operation_id = ${operationId} and kind = ${kind}
      limit 1
      ${lockClause}
    `;
    return rows[0] ? toEntry(rows[0]) : undefined;
  }
}
