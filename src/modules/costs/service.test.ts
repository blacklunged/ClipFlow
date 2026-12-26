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
  type NewCostEntry,
  type ReleaseReserveRecord,
  type SettleReserveRecord,
} from './types.js';

class MemoryCostRepository implements CostRepository {
  readonly entries = new Map<string, CostEntry>();
  private tick = Date.parse('2026-12-26T10:00:00.000Z');

  async record(entry: NewCostEntry): Promise<CostRecordResult> {
    const existing = this.find(entry.operationId, entry.kind);
    if (existing) {
      if (existing.requestFingerprint !== entry.requestFingerprint)
        throw new CostIdempotencyConflictError(entry.operationId, entry.kind);
      return { entry: structuredClone(existing), reused: true };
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
      const linked = { ...existing, reserveId: reserve.id, updatedAt: now };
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
    value: new CostService(repository, () => `cost-${++nextId}`),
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
