import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatDecimalMoney,
  MAX_COST_AMOUNT_MICROS,
  parseDecimalMoney,
  validateAmountMicros,
} from './money.js';
import { CostService } from './service.js';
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
  type CostKind,
  type CostListFilter,
  type CostRecordResult,
  type CostReleaseResult,
  type CostRepository,
  CostReserveNotFoundError,
  CostReserveStateConflictError,
  type CostSettlementResult,
  type CostUsage,
  CostValidationError,
  type NewBudget,
  type NewCostEntry,
  type ReleaseReserveRecord,
  type SettleReserveRecord,
} from './types.js';

class MemoryCostRepository implements CostRepository {
  readonly entries = new Map<string, CostEntry>();
  readonly budgets = new Map<string, Budget>();
  private tick = Date.parse('2026-12-26T10:00:00.000Z');

  async createBudget(input: NewBudget): Promise<BudgetRecordResult> {
    const existing = [...this.budgets.values()].find(
      (budget) =>
        budget.scope === input.scope &&
        budget.periodStart === input.periodStart &&
        budget.periodEnd === input.periodEnd &&
        budget.currency === input.currency,
    );
    if (existing) {
      if (existing.limitMicros !== input.limitMicros)
        throw new BudgetConflictError(existing.id);
      return { budget: structuredClone(existing), reused: true };
    }
    const now = this.nextDate();
    const budget: Budget = {
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    this.budgets.set(budget.id, budget);
    return { budget: structuredClone(budget), reused: false };
  }

  async findBudgetById(id: string): Promise<Budget | undefined> {
    const budget = this.budgets.get(id);
    return budget ? structuredClone(budget) : undefined;
  }

  async listBudgets(filter: BudgetListFilter = {}): Promise<Budget[]> {
    return [...this.budgets.values()]
      .filter(
        (budget) =>
          (filter.scope === undefined || budget.scope === filter.scope) &&
          (filter.currency === undefined ||
            budget.currency === filter.currency),
      )
      .sort(
        (left, right) =>
          left.periodStart.localeCompare(right.periodStart) ||
          left.scope.localeCompare(right.scope) ||
          left.currency.localeCompare(right.currency) ||
          left.id.localeCompare(right.id),
      )
      .map((budget) => structuredClone(budget));
  }

  async getBudgetUsage(id: string): Promise<BudgetUsage | undefined> {
    const budget = this.budgets.get(id);
    return budget ? this.budgetUsage(budget) : undefined;
  }

  async record(entry: NewCostEntry): Promise<CostRecordResult> {
    const existing = this.find(entry.operationId, entry.kind);
    if (existing) {
      if (existing.requestFingerprint !== entry.requestFingerprint)
        throw new CostIdempotencyConflictError(entry.operationId, entry.kind);
      return { entry: structuredClone(existing), reused: true };
    }
    if (entry.kind === 'reserve' && entry.budgetId) {
      const budget = this.budgets.get(entry.budgetId);
      if (!budget) throw new BudgetNotFoundError(entry.budgetId);
      if (budget.currency !== entry.currency)
        throw new BudgetCurrencyMismatchError(
          budget.id,
          budget.currency,
          entry.currency,
        );
      const usage = this.budgetUsage(budget);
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
    const now = this.nextDate();
    const created: CostEntry = {
      id: entry.id,
      operationId: entry.operationId,
      kind: entry.kind,
      status: entry.kind === 'reserve' ? 'active' : 'recorded',
      workId: entry.workId,
      pipelineAttemptId: entry.pipelineAttemptId,
      actorId: entry.actorId,
      currency: entry.currency,
      amountMicros: entry.amountMicros,
      budgetId: entry.budgetId ?? null,
      requestFingerprint: entry.requestFingerprint,
      evidence: structuredClone(entry.evidence),
      metadata: structuredClone(entry.metadata),
      reserveId: null,
      closedAt: null,
      release: null,
      createdAt: now,
      updatedAt: now,
    };
    this.entries.set(this.key(created.operationId, created.kind), created);
    return { entry: structuredClone(created), reused: false };
  }

  async settleReserve(
    input: SettleReserveRecord,
  ): Promise<CostSettlementResult> {
    const reserve = this.find(input.reserveOperationId, 'reserve');
    if (!reserve) throw new CostReserveNotFoundError(input.reserveOperationId);
    if (reserve.currency !== input.actual.currency)
      throw new CostCurrencyMismatchError(
        reserve.operationId,
        reserve.currency,
        input.actual.currency,
      );
    if (
      input.expectedBudgetId !== undefined &&
      input.expectedBudgetId !== null &&
      input.expectedBudgetId !== reserve.budgetId
    )
      throw new CostIdempotencyConflictError(
        input.actual.operationId,
        input.actual.kind,
      );
    const existing = this.find(input.actual.operationId, 'actual');
    if (existing) {
      if (existing.requestFingerprint !== input.actual.requestFingerprint)
        throw new CostIdempotencyConflictError(
          input.actual.operationId,
          'actual',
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
        return {
          entry: structuredClone(existing),
          reserve: structuredClone(reserve),
          reused: true,
        };
      }
      if (existing.reserveId !== null && existing.reserveId !== reserve.id)
        throw new CostReserveStateConflictError(
          reserve.operationId,
          reserve.status,
        );
      const now = this.nextDate();
      const linked = {
        ...existing,
        budgetId: reserve.budgetId ?? existing.budgetId ?? null,
        reserveId: reserve.id,
        updatedAt: now,
      };
      const settledReserve: CostEntry = {
        ...reserve,
        status: 'settled',
        closedAt: now,
        updatedAt: now,
      };
      this.entries.set(this.key(existing.operationId, 'actual'), linked);
      this.entries.set(
        this.key(reserve.operationId, 'reserve'),
        settledReserve,
      );
      return {
        entry: structuredClone(linked),
        reserve: structuredClone(settledReserve),
        reused: false,
      };
    }
    if (reserve.status !== 'active')
      throw new CostReserveStateConflictError(
        reserve.operationId,
        reserve.status,
      );
    const now = this.nextDate();
    const actual: CostEntry = {
      id: input.actual.id,
      operationId: input.actual.operationId,
      kind: 'actual',
      status: 'recorded',
      workId: input.actual.workId,
      pipelineAttemptId: input.actual.pipelineAttemptId,
      actorId: input.actual.actorId,
      currency: input.actual.currency,
      amountMicros: input.actual.amountMicros,
      budgetId: reserve.budgetId ?? null,
      requestFingerprint: input.actual.requestFingerprint,
      evidence: structuredClone(input.actual.evidence),
      metadata: structuredClone(input.actual.metadata),
      reserveId: reserve.id,
      closedAt: null,
      release: null,
      createdAt: now,
      updatedAt: now,
    };
    const settledReserve: CostEntry = {
      ...reserve,
      status: 'settled',
      closedAt: now,
      updatedAt: now,
    };
    this.entries.set(this.key(actual.operationId, 'actual'), actual);
    this.entries.set(this.key(reserve.operationId, 'reserve'), settledReserve);
    return {
      entry: structuredClone(actual),
      reserve: structuredClone(settledReserve),
      reused: false,
    };
  }

  async releaseReserve(
    input: ReleaseReserveRecord,
  ): Promise<CostReleaseResult> {
    const reserve = this.find(input.operationId, 'reserve');
    if (!reserve) throw new CostReserveNotFoundError(input.operationId);
    if (reserve.status === 'released') {
      if (reserve.release?.fingerprint !== input.releaseFingerprint)
        throw new CostIdempotencyConflictError(input.operationId, 'release');
      return { reserve: structuredClone(reserve), reused: true };
    }
    if (reserve.status !== 'active')
      throw new CostReserveStateConflictError(
        reserve.operationId,
        reserve.status,
      );
    const now = this.nextDate();
    const released: CostEntry = {
      ...reserve,
      status: 'released',
      closedAt: now,
      updatedAt: now,
      release: {
        actorId: input.actorId,
        reason: input.reason,
        fingerprint: input.releaseFingerprint,
        evidence: structuredClone(input.evidence),
        metadata: structuredClone(input.metadata),
      },
    };
    this.entries.set(this.key(reserve.operationId, 'reserve'), released);
    return { reserve: structuredClone(released), reused: false };
  }

  async findById(id: string): Promise<CostEntry | undefined> {
    const entry = [...this.entries.values()].find((item) => item.id === id);
    return entry ? structuredClone(entry) : undefined;
  }

  async findByOperation(
    operationId: string,
    kind: CostKind,
  ): Promise<CostEntry | undefined> {
    const entry = this.find(operationId, kind);
    return entry ? structuredClone(entry) : undefined;
  }

  async list(filter: CostListFilter = {}): Promise<CostEntry[]> {
    return [...this.entries.values()]
      .filter(
        (entry) =>
          (filter.operationId === undefined ||
            entry.operationId === filter.operationId) &&
          (filter.kind === undefined || entry.kind === filter.kind) &&
          (filter.currency === undefined ||
            entry.currency === filter.currency) &&
          (filter.workId === undefined || entry.workId === filter.workId) &&
          (filter.pipelineAttemptId === undefined ||
            entry.pipelineAttemptId === filter.pipelineAttemptId),
      )
      .sort(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.id.localeCompare(right.id),
      )
      .map((entry) => structuredClone(entry));
  }

  async getUsage(currency: string): Promise<CostUsage> {
    let estimateMicros = 0n;
    let activeReserveMicros = 0n;
    let actualMicros = 0n;
    for (const entry of this.entries.values()) {
      if (entry.currency !== currency) continue;
      if (entry.kind === 'estimate') estimateMicros += entry.amountMicros;
      if (entry.kind === 'reserve' && entry.status === 'active')
        activeReserveMicros += entry.amountMicros;
      if (entry.kind === 'actual') actualMicros += entry.amountMicros;
    }
    return { currency, estimateMicros, activeReserveMicros, actualMicros };
  }

  async withCurrencyLock<T>(
    _currency: string,
    work: (repository: CostRepository) => Promise<T>,
  ): Promise<T> {
    return work(this);
  }

  private key(operationId: string, kind: CostKind): string {
    return `${operationId}:${kind}`;
  }

  private budgetUsage(budget: Budget): BudgetUsage {
    let actualMicros = 0n;
    let activeReserveMicros = 0n;
    for (const entry of this.entries.values()) {
      if (entry.budgetId !== budget.id) continue;
      if (entry.kind === 'actual') actualMicros += entry.amountMicros;
      if (entry.kind === 'reserve' && entry.status === 'active')
        activeReserveMicros += entry.amountMicros;
    }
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

  private find(operationId: string, kind: CostKind): CostEntry | undefined {
    return this.entries.get(this.key(operationId, kind));
  }

  private nextDate(): string {
    const value = new Date(this.tick);
    this.tick += 1_000;
    return value.toISOString();
  }
}

function service() {
  const repository = new MemoryCostRepository();
  let nextId = 0;
  return {
    repository,
    value: new CostService(
      repository,
      () => `cost-${++nextId}`,
      () => `budget-${++nextId}`,
    ),
  };
}

describe('cost money', () => {
  it('preserves exact micro-unit amounts and rejects unsafe ranges', () => {
    const maximum = parseDecimalMoney('9223372036854.775807', 'USD');
    assert.equal(maximum.amountMicros, MAX_COST_AMOUNT_MICROS);
    assert.equal(formatDecimalMoney(maximum), '9223372036854.775807');
    assert.equal(parseDecimalMoney('0.000001', 'RUB').amountMicros, 1n);
    assert.equal(
      formatDecimalMoney({ currency: 'RUB', amountMicros: 1200000n }),
      '1.2',
    );

    assert.throws(
      () => parseDecimalMoney('9223372036854.775808', 'USD'),
      (error: unknown) =>
        error instanceof CostValidationError &&
        error.code === 'COST_INVALID_INPUT',
    );
    assert.throws(
      () => parseDecimalMoney('0.0000001', 'USD'),
      (error: unknown) => error instanceof CostValidationError,
    );
    assert.throws(
      () => parseDecimalMoney(0.1 as unknown as string, 'USD'),
      (error: unknown) => error instanceof CostValidationError,
    );
    assert.throws(
      () => validateAmountMicros(1),
      (error: unknown) => error instanceof CostValidationError,
    );
    assert.throws(
      () => parseDecimalMoney('1', 'usd'),
      (error: unknown) => error instanceof CostValidationError,
    );
  });
});

describe('cost service', () => {
  it('keeps estimates, reserves and actuals distinct and idempotent', async () => {
    const { value } = service();
    const estimateInput = {
      operationId: 'operation-1',
      actorId: 'operator-1',
      currency: 'USD',
      amountMicros: 1_234_567n,
      evidence: { source: 'provider-price' },
      metadata: { model: 'fixture-v1', details: { b: 2, a: 1 } },
    };
    const estimate = await value.recordEstimate(estimateInput);
    const reserve = await value.reserve({
      ...estimateInput,
      amountMicros: 7_500_000n,
    });
    const actual = await value.recordActual({
      ...estimateInput,
      amountMicros: 1_250_001n,
    });

    assert.equal(estimate.entry.kind, 'estimate');
    assert.equal(estimate.entry.status, 'recorded');
    assert.equal(reserve.entry.kind, 'reserve');
    assert.equal(reserve.entry.status, 'active');
    assert.equal(actual.entry.kind, 'actual');
    assert.equal(actual.entry.status, 'recorded');
    assert.equal(actual.entry.amountMicros, 1_250_001n);
    assert.equal(
      new Set([estimate.entry.id, reserve.entry.id, actual.entry.id]).size,
      3,
    );

    const retried = await value.recordEstimate({
      ...estimateInput,
      metadata: { details: { a: 1, b: 2 }, model: 'fixture-v1' },
    });
    assert.equal(retried.reused, true);
    assert.equal(retried.entry.id, estimate.entry.id);
    assert.equal((await value.list({ operationId: 'operation-1' })).length, 3);

    await assert.rejects(
      value.recordEstimate({ ...estimateInput, amountMicros: 1_234_568n }),
      (error: unknown) =>
        error instanceof CostIdempotencyConflictError &&
        error.code === 'COST_IDEMPOTENCY_CONFLICT',
    );

    const usage = await value.usage('USD');
    assert.equal(usage.estimateMicros, 1_234_567n);
    assert.equal(usage.activeReserveMicros, 7_500_000n);
    assert.equal(usage.actualMicros, 1_250_001n);
  });

  it('settles and releases reserves without duplicating records', async () => {
    const { value } = service();
    const settleOperation = {
      operationId: 'operation-settle',
      actorId: 'operator-1',
      currency: 'USD',
      amountMicros: 2_000_000n,
    };
    const reserve = await value.reserve(settleOperation);
    const settleInput = {
      ...settleOperation,
      amountMicros: 2_100_001n,
      evidence: { source: 'provider-invoice', invoiceId: 'inv-1' },
    };
    const settled = await value.settle(settleInput);
    assert.equal(settled.reused, false);
    assert.equal(settled.reserve.status, 'settled');
    assert.equal(settled.reserve.closedAt === null, false);
    assert.equal(settled.entry.status, 'recorded');
    assert.equal(settled.entry.reserveId, reserve.entry.id);
    assert.equal(settled.entry.amountMicros, 2_100_001n);

    const repeated = await value.settle(settleInput);
    assert.equal(repeated.reused, true);
    assert.equal(repeated.entry.id, settled.entry.id);
    assert.equal(
      (await value.list({ operationId: 'operation-settle' })).length,
      2,
    );
    await assert.rejects(
      value.settle({ ...settleInput, amountMicros: 2_100_002n }),
      (error: unknown) => error instanceof CostIdempotencyConflictError,
    );
    await assert.rejects(
      value.release({
        operationId: 'operation-settle',
        actorId: 'operator-1',
        reason: 'too late',
      }),
      (error: unknown) =>
        error instanceof CostReserveStateConflictError &&
        error.status === 'settled',
    );

    const releaseOperation = {
      operationId: 'operation-release',
      actorId: 'operator-1',
      currency: 'USD',
      amountMicros: 3_000_000n,
    };
    await value.reserve(releaseOperation);
    const releaseInput = {
      operationId: releaseOperation.operationId,
      actorId: 'operator-1',
      reason: 'provider confirmed no charge',
      evidence: { source: 'provider-confirmation' },
    };
    const released = await value.release(releaseInput);
    assert.equal(released.reused, false);
    assert.equal(released.reserve.status, 'released');
    assert.equal(released.reserve.release?.reason, releaseInput.reason);

    const repeatedRelease = await value.release(releaseInput);
    assert.equal(repeatedRelease.reused, true);
    assert.equal(repeatedRelease.reserve.id, released.reserve.id);
    await assert.rejects(
      value.release({ ...releaseInput, reason: 'different reason' }),
      (error: unknown) => error instanceof CostIdempotencyConflictError,
    );
    await assert.rejects(
      value.settle({
        ...releaseOperation,
        amountMicros: 0n,
      }),
      (error: unknown) =>
        error instanceof CostReserveStateConflictError &&
        error.status === 'released',
    );

    const currencyReserve = await value.reserve({
      operationId: 'operation-currency',
      actorId: 'operator-1',
      currency: 'USD',
      amountMicros: 1_000_000n,
    });
    assert.equal(currencyReserve.entry.status, 'active');
    await assert.rejects(
      value.settle({
        operationId: 'operation-currency',
        actorId: 'operator-1',
        currency: 'EUR',
        amountMicros: 1_000_000n,
      }),
      (error: unknown) => error instanceof CostCurrencyMismatchError,
    );
    assert.equal(
      (await value.findByOperation('operation-currency', 'reserve'))?.status,
      'active',
    );
    await assert.rejects(
      value.release({
        operationId: 'missing-operation',
        actorId: 'operator-1',
        reason: 'missing',
      }),
      (error: unknown) => error instanceof CostReserveNotFoundError,
    );
  });
});

describe('cost budgets', () => {
  it('stores exact scoped half-open budgets and rejects invalid definitions', async () => {
    const { value } = service();
    const created = await value.createBudget({
      scope: 'provider:openrouter',
      periodStart: '2026-12-01T03:00:00+03:00',
      periodEnd: '2026-12-02T00:00:00Z',
      currency: 'USD',
      limitMicros: 9_007_199_254_740_993n,
    });

    assert.equal(created.reused, false);
    assert.equal(created.budget.periodStart, '2026-12-01T00:00:00.000Z');
    assert.equal(created.budget.periodEnd, '2026-12-02T00:00:00.000Z');
    assert.equal(created.budget.limitMicros, 9_007_199_254_740_993n);

    const repeated = await value.createBudget({
      scope: 'provider:openrouter',
      periodStart: '2026-12-01T00:00:00Z',
      periodEnd: '2026-12-02T00:00:00Z',
      currency: 'USD',
      limitMicros: 9_007_199_254_740_993n,
    });
    assert.equal(repeated.reused, true);
    assert.equal(repeated.budget.id, created.budget.id);

    await assert.rejects(
      value.createBudget({
        scope: 'provider:openrouter',
        periodStart: '2026-12-01T00:00:00Z',
        periodEnd: '2026-12-02T00:00:00Z',
        currency: 'USD',
        limitMicros: 1n,
      }),
      (error: unknown) => error instanceof BudgetConflictError,
    );
    assert.throws(
      () =>
        value.createBudget({
          scope: 'provider:openrouter',
          periodStart: '2026-12-02T00:00:00Z',
          periodEnd: '2026-12-02T00:00:00Z',
          currency: 'USD',
          limitMicros: 1n,
        }),
      (error: unknown) =>
        error instanceof CostValidationError && error.field === 'periodEnd',
    );
    assert.throws(
      () =>
        value.createBudget({
          scope: '   ',
          periodStart: '2026-12-01T00:00:00Z',
          periodEnd: '2026-12-02T00:00:00Z',
          currency: 'USD',
          limitMicros: 1n,
        }),
      (error: unknown) =>
        error instanceof CostValidationError && error.field === 'scope',
    );
    assert.throws(
      () =>
        value.createBudget({
          scope: 'provider:openrouter',
          periodStart: '2026-12-01T00:00:00Z',
          periodEnd: '2026-12-02T00:00:00Z',
          currency: 'USD',
          limitMicros: 1 as unknown as bigint,
        }),
      (error: unknown) =>
        error instanceof CostValidationError && error.field === 'limitMicros',
    );
  });

  it('enforces limits, currency and idempotency without partial reserves', async () => {
    const { value } = service();
    const budget = (
      await value.createBudget({
        scope: 'provider:openrouter',
        periodStart: '2026-12-01T00:00:00Z',
        periodEnd: '2026-12-02T00:00:00Z',
        currency: 'USD',
        limitMicros: 100n,
      })
    ).budget;
    const otherBudget = (
      await value.createBudget({
        scope: 'provider:other',
        periodStart: '2026-12-01T00:00:00Z',
        periodEnd: '2026-12-02T00:00:00Z',
        currency: 'USD',
        limitMicros: 100n,
      })
    ).budget;

    const firstInput = {
      operationId: 'budget-operation-1',
      actorId: 'operator-1',
      currency: 'USD',
      amountMicros: 60n,
      budgetId: budget.id,
      metadata: { model: 'fixture-v1' },
    };
    const first = await value.reserve(firstInput);
    assert.equal(first.reused, false);
    assert.equal(first.entry.budgetId, budget.id);

    const repeated = await value.reserve(firstInput);
    assert.equal(repeated.reused, true);
    assert.equal(repeated.entry.id, first.entry.id);
    await assert.rejects(
      value.reserve({ ...firstInput, amountMicros: 61n }),
      (error: unknown) => error instanceof CostIdempotencyConflictError,
    );
    await assert.rejects(
      value.reserve({ ...firstInput, budgetId: otherBudget.id }),
      (error: unknown) => error instanceof CostIdempotencyConflictError,
    );

    await assert.rejects(
      value.reserve({
        operationId: 'budget-too-large',
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 41n,
        budgetId: budget.id,
      }),
      (error: unknown) =>
        error instanceof BudgetLimitExceededError &&
        error.availableMicros === 40n &&
        error.requestedMicros === 41n,
    );
    assert.equal(
      await value.findByOperation('budget-too-large', 'reserve'),
      undefined,
    );
    assert.equal(
      (await value.list({ operationId: 'budget-too-large' })).length,
      0,
    );

    await assert.rejects(
      value.reserve({
        operationId: 'budget-wrong-currency',
        actorId: 'operator-1',
        currency: 'EUR',
        amountMicros: 1n,
        budgetId: budget.id,
      }),
      (error: unknown) => error instanceof BudgetCurrencyMismatchError,
    );
    await assert.rejects(
      value.reserve({
        operationId: 'budget-missing',
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 1n,
        budgetId: 'missing-budget',
      }),
      (error: unknown) => error instanceof BudgetNotFoundError,
    );
    assert.deepEqual(await value.budgetUsage(budget.id), {
      budgetId: budget.id,
      scope: budget.scope,
      periodStart: budget.periodStart,
      periodEnd: budget.periodEnd,
      currency: budget.currency,
      limitMicros: 100n,
      actualMicros: 0n,
      activeReserveMicros: 60n,
      availableMicros: 40n,
    });
  });

  it('allows one of two concurrent reservations when one operation remains', async () => {
    const { value } = service();
    const budget = (
      await value.createBudget({
        scope: 'provider:openrouter',
        periodStart: '2026-12-01T00:00:00Z',
        periodEnd: '2026-12-02T00:00:00Z',
        currency: 'USD',
        limitMicros: 100n,
      })
    ).budget;
    const providerCalls: string[] = [];
    const attempt = async (operationId: string) => {
      const result = await value.reserve({
        operationId,
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 100n,
        budgetId: budget.id,
      });
      providerCalls.push(operationId);
      return result;
    };

    const results = await Promise.allSettled([
      attempt('budget-concurrent-a'),
      attempt('budget-concurrent-b'),
    ]);
    const succeeded = results.filter(
      (result): result is PromiseFulfilledResult<CostRecordResult> =>
        result.status === 'fulfilled',
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );

    assert.equal(succeeded.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0]?.reason instanceof BudgetLimitExceededError, true);
    assert.equal(providerCalls.length, 1);
    assert.equal((await value.list({ kind: 'reserve' })).length, 1);
    assert.equal((await value.budgetUsage(budget.id))?.availableMicros, 0n);
  });

  it('restores room after release and counts settled actuals once', async () => {
    const { value } = service();
    const budget = (
      await value.createBudget({
        scope: 'provider:openrouter',
        periodStart: '2026-12-01T00:00:00Z',
        periodEnd: '2026-12-02T00:00:00Z',
        currency: 'USD',
        limitMicros: 100n,
      })
    ).budget;
    await value.reserve({
      operationId: 'budget-release',
      actorId: 'operator-1',
      currency: 'USD',
      amountMicros: 100n,
      budgetId: budget.id,
    });
    await assert.rejects(
      value.reserve({
        operationId: 'budget-blocked',
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 1n,
        budgetId: budget.id,
      }),
      (error: unknown) => error instanceof BudgetLimitExceededError,
    );

    await value.release({
      operationId: 'budget-release',
      actorId: 'operator-1',
      reason: 'provider confirmed no charge',
    });
    assert.deepEqual(
      {
        active: (await value.budgetUsage(budget.id))?.activeReserveMicros,
        available: (await value.budgetUsage(budget.id))?.availableMicros,
      },
      { active: 0n, available: 100n },
    );

    await value.reserve({
      operationId: 'budget-settle',
      actorId: 'operator-1',
      currency: 'USD',
      amountMicros: 60n,
      budgetId: budget.id,
    });
    const settled = await value.settle({
      operationId: 'budget-settle',
      actorId: 'operator-1',
      currency: 'USD',
      amountMicros: 150n,
    });
    assert.equal(settled.entry.budgetId, budget.id);
    assert.deepEqual(await value.budgetUsage(budget.id), {
      budgetId: budget.id,
      scope: budget.scope,
      periodStart: budget.periodStart,
      periodEnd: budget.periodEnd,
      currency: budget.currency,
      limitMicros: 100n,
      actualMicros: 150n,
      activeReserveMicros: 0n,
      availableMicros: -50n,
    });
    await assert.rejects(
      value.reserve({
        operationId: 'budget-after-overspend',
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 1n,
        budgetId: budget.id,
      }),
      (error: unknown) =>
        error instanceof BudgetLimitExceededError &&
        error.availableMicros === -50n,
    );
  });
});
