import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RecognitionAdapterError,
  RecognitionError,
  RecognitionIdempotencyConflictError,
  type CompleteRecognitionDispatchInput,
  type CompleteRecognitionReconciliationInput,
  type ExecuteRecognitionCommand,
  type PreparedRecognitionOperation,
  type RecognitionCachePort,
  type RecognitionCostPort,
  type RecognitionDispatchCommand,
  type RecognitionDispatchOutcome,
  type RecognitionDispatchPort,
  type RecognitionOperationRecord,
  type RecognitionOperationRepository,
  type RecognitionReconciliationCommand,
  type RecognitionReconciliationOutcome,
  type RecognitionReconciliationPort,
} from './recognition-types.js';
import {
  DEFAULT_RECOGNITION_DISPATCH_TIMEOUT_MS,
  RecognitionService,
} from './recognition-service.js';
import type { TranscriptCacheIdentity } from './cache-coverage.js';
import type { TranscriptionService } from './service.js';

const identity: TranscriptCacheIdentity = {
  sourceArtifactId: 'artifact-audio-1',
  sourceSha256: 'a'.repeat(64),
  audioRef: 'artifact-audio-1:track-0',
  trackIndex: 0,
  streamIndex: 1,
  language: 'ru',
  contractVersion: 'deepgram-v1',
  normalizationVersion: 'normalized-words-v1',
  asr: {
    provider: 'deepgram',
    endpoint: 'https://api.deepgram.com/v1/listen',
    model: 'nova-3',
    options: { smart_format: true, utterances: true },
  },
};

function command(
  overrides: Partial<ExecuteRecognitionCommand> = {},
): ExecuteRecognitionCommand {
  return {
    idempotencyKey: 'step-1/attempt-1',
    actorId: 'operator-1',
    workId: 'work-1',
    pipelineStepId: 'step-1',
    pipelineAttemptId: 'attempt-1',
    budgetId: 'budget-1',
    identity,
    intervals: [{ startMs: 1_000, endMs: 3_000 }],
    estimate: { currency: 'USD', amountMicros: 1_234_567n },
    ...overrides,
  };
}

class MemoryCosts implements RecognitionCostPort {
  readonly reserves = new Map<
    string,
    {
      status: 'active' | 'settled' | 'released';
      currency: string;
      amountMicros: bigint;
    }
  >();
  readonly actuals = new Map<
    string,
    { status: 'recorded'; currency: string; amountMicros: bigint }
  >();
  reserveCalls = 0;
  settleCalls = 0;
  releaseCalls = 0;
  failReserve = false;

  async reserve(input: Parameters<RecognitionCostPort['reserve']>[0]) {
    this.reserveCalls += 1;
    if (this.failReserve) throw new Error('budget denied');
    const existing = this.reserves.get(input.operationId);
    if (existing) return { entry: existing, reused: true };
    const entry = {
      status: 'active' as const,
      currency: input.currency,
      amountMicros: input.amountMicros,
    };
    this.reserves.set(input.operationId, entry);
    return { entry, reused: false };
  }

  async settle(input: Parameters<RecognitionCostPort['settle']>[0]) {
    this.settleCalls += 1;
    const reserve = this.reserves.get(input.operationId);
    if (reserve?.status !== 'active') throw new Error('RESERVE_NOT_ACTIVE');
    reserve.status = 'settled';
    const actual = {
      status: 'recorded' as const,
      currency: input.currency,
      amountMicros: input.amountMicros,
    };
    this.actuals.set(input.operationId, actual);
    return { entry: actual, reused: false };
  }

  async release(input: Parameters<RecognitionCostPort['release']>[0]) {
    this.releaseCalls += 1;
    const reserve = this.reserves.get(input.operationId);
    if (reserve?.status === 'released') return { reserve, reused: true };
    if (reserve?.status !== 'active') throw new Error('RESERVE_NOT_ACTIVE');
    reserve.status = 'released';
    return { reserve, reused: false };
  }

  async findByOperation(operationId: string, kind: 'reserve' | 'actual') {
    return kind === 'reserve'
      ? this.reserves.get(operationId)
      : this.actuals.get(operationId);
  }
}

class MemoryOperations implements RecognitionOperationRepository {
  private readonly byId = new Map<string, MutableOperation>();
  private readonly byRequest = new Map<string, MutableOperation>();
  private clock = 0;
  createCalls = 0;
  failCreatePrepared = false;
  failNextClaimDispatch = false;
  hideNextFindByRequest = false;

  constructor(private readonly now: () => Date = () => new Date()) {}

  async createPrepared(operation: PreparedRecognitionOperation) {
    this.createCalls += 1;
    if (this.failCreatePrepared) throw new Error('operation storage failed');
    const requestId = `${operation.actorId}\0${operation.requestKey}`;
    const existing = this.byRequest.get(requestId);
    if (existing) {
      if (existing.requestFingerprint !== operation.requestFingerprint)
        throw new RecognitionIdempotencyConflictError(existing.id);
      return { operation: structuredClone(existing), created: false };
    }
    const createdAt = new Date(
      Date.UTC(2026, 11, 26, 10, 0, this.clock++),
    ).toISOString();
    const record: MutableOperation = {
      ...operation,
      state: 'prepared',
      reconciliationStatus: 'not_required',
      providerRequestId: null,
      actualMicros: null,
      resultRef: null,
      errorCode: null,
      createdAt,
      updatedAt: createdAt,
      dispatchedAt: null,
      reconciledAt: null,
    };
    this.byId.set(record.id, record);
    this.byRequest.set(requestId, record);
    return { operation: structuredClone(record), created: true };
  }

  async findByRequest(actorId: string, requestKey: string) {
    if (this.hideNextFindByRequest) {
      this.hideNextFindByRequest = false;
      return undefined;
    }
    const record = this.byRequest.get(`${actorId}\0${requestKey}`);
    return record ? structuredClone(record) : undefined;
  }

  async get(operationId: string) {
    const record = this.byId.get(operationId);
    return record ? structuredClone(record) : undefined;
  }

  async claimDispatch(operationId: string) {
    if (this.failNextClaimDispatch) {
      this.failNextClaimDispatch = false;
      throw new Error('dispatch claim failed');
    }
    const record = this.byId.get(operationId);
    if (record?.state !== 'prepared') return undefined;
    record.state = 'dispatched';
    record.dispatchedAt = this.now().toISOString();
    record.updatedAt = record.dispatchedAt;
    return structuredClone(record);
  }

  async recoverStaleDispatch(operationId: string, staleBefore: Date) {
    const record = this.byId.get(operationId);
    if (
      record?.state !== 'dispatched' ||
      record.dispatchedAt === null ||
      Date.parse(record.dispatchedAt) > staleBefore.getTime()
    )
      return undefined;
    record.state = 'uncertain';
    record.reconciliationStatus = 'pending';
    record.errorCode = record.errorCode ?? 'DISPATCH_LEASE_EXPIRED';
    record.updatedAt = this.now().toISOString();
    return structuredClone(record);
  }

  async completeDispatch(input: CompleteRecognitionDispatchInput) {
    const record = this.byId.get(input.operationId);
    if (record?.state !== 'dispatched') return undefined;
    record.state = input.state;
    record.reconciliationStatus =
      input.state === 'not_charged' ? 'no_charge' : 'pending';
    record.providerRequestId =
      input.providerRequestId ?? record.providerRequestId;
    record.resultRef = input.resultRef ?? record.resultRef;
    record.errorCode = input.errorCode;
    if (input.state === 'not_charged') record.reconciledAt = record.createdAt;
    return structuredClone(record);
  }

  async completeReconciliation(input: CompleteRecognitionReconciliationInput) {
    const record = this.byId.get(input.operationId);
    if (
      !record ||
      !['uncertain', 'succeeded'].includes(record.state) ||
      !['not_required', 'pending'].includes(record.reconciliationStatus)
    )
      return undefined;
    record.state = input.state;
    record.reconciliationStatus = input.reconciliationStatus;
    record.providerRequestId =
      input.providerRequestId ?? record.providerRequestId;
    record.actualMicros = input.actualMicros;
    record.errorCode = input.errorCode;
    if (input.reconciliationStatus !== 'pending')
      record.reconciledAt = record.createdAt;
    return structuredClone(record);
  }

  setState(operationId: string, state: MutableOperation['state']): void {
    const record = this.byId.get(operationId);
    if (!record) throw new Error('operation fixture missing');
    record.state = state;
    record.reconciliationStatus =
      state === 'prepared' || state === 'dispatched' || state === 'failed'
        ? 'not_required'
        : state === 'not_charged'
          ? 'no_charge'
          : 'pending';
    record.reconciledAt = state === 'not_charged' ? record.createdAt : null;
  }
}

type MutableOperation = {
  -readonly [Key in keyof RecognitionOperationRecord]: RecognitionOperationRecord[Key];
};

class StaticCache implements RecognitionCachePort {
  records: Awaited<ReturnType<RecognitionCachePort['listRecords']>> = [];
  async listRecords() {
    return this.records;
  }
}

class TestAdapter
  implements RecognitionDispatchPort, RecognitionReconciliationPort
{
  dispatchCalls = 0;
  reconcileCalls = 0;
  dispatchGate: Promise<void> | undefined;
  dispatchOutcome: (
    command: RecognitionDispatchCommand,
  ) => Promise<RecognitionDispatchOutcome> = async () => ({
    outcome: 'completed',
    providerRequestId: 'provider-request-1',
  });
  reconcileOutcome: (
    command: RecognitionReconciliationCommand,
  ) => Promise<RecognitionReconciliationOutcome> = async () => ({
    outcome: 'uncertain',
    errorCode: 'NOT_CONFIGURED',
  });

  async dispatch(command: RecognitionDispatchCommand) {
    this.dispatchCalls += 1;
    if (this.dispatchGate) await this.dispatchGate;
    return this.dispatchOutcome(command);
  }

  async reconcile(command: RecognitionReconciliationCommand) {
    this.reconcileCalls += 1;
    return this.reconcileOutcome(command);
  }
}

function makeService(
  options: {
    costs?: MemoryCosts;
    operations?: MemoryOperations;
    cache?: StaticCache;
    adapter?: TestAdapter;
    configured?: boolean;
    dispatchTimeoutMs?: number;
    now?: () => Date;
  } = {},
) {
  const now = options.now ?? (() => new Date());
  const costs = options.costs ?? new MemoryCosts();
  const operations = options.operations ?? new MemoryOperations(now);
  const cache = options.cache ?? new StaticCache();
  const adapter = options.adapter ?? new TestAdapter();
  adapter.reconcileOutcome = async () => ({
    outcome: 'charged',
    providerRequestId: 'provider-request-1',
    cost: { currency: 'USD', amountMicros: 1_100_000n },
  });
  const transcription = {
    import: async (workId: string, actorId: string) => ({
      id: `manual-${workId}-${actorId}`,
      revision: 1,
      audioArtifactId: identity.sourceArtifactId,
      timeBase: 'source' as const,
      segments: [],
    }),
  } satisfies Pick<TranscriptionService, 'import'>;
  const configured = options.configured ?? true;
  return {
    service: new RecognitionService({
      operations,
      cache,
      costs,
      transcription,
      now,
      ...(options.dispatchTimeoutMs === undefined
        ? {}
        : { dispatchTimeoutMs: options.dispatchTimeoutMs }),
      ...(configured ? { dispatch: adapter, reconciliation: adapter } : {}),
    }),
    costs,
    operations,
    cache,
    adapter,
  };
}

test('timeout after dispatch becomes uncertain and redelivery never pays twice', async () => {
  const setup = makeService();
  setup.adapter.dispatchOutcome = async () => {
    throw new RecognitionAdapterError(
      'ADAPTER_TIMEOUT',
      'provider-request-timeout',
    );
  };

  const first = await setup.service.execute(command());
  assert.equal(first.kind, 'operation');
  assert.equal(first.operation.state, 'uncertain');
  assert.equal(first.operation.reconciliationStatus, 'pending');
  assert.equal(first.operation.providerRequestId, 'provider-request-timeout');
  assert.deepEqual(first.operation.expense, {
    state: 'reserved',
    currency: 'USD',
    estimateMicros: 1_234_567n,
    reserveMicros: 1_234_567n,
    actualMicros: null,
  });
  assert.deepEqual(first.operation.error, { code: 'ADAPTER_TIMEOUT' });
  assert.equal(first.operation.manualImportAvailable, true);

  const redelivered = await setup.service.execute(command());
  assert.equal(redelivered.kind, 'operation');
  assert.equal(redelivered.operation.id, first.operation.id);
  assert.equal(redelivered.dispatch, 'reused');
  assert.equal(setup.adapter.dispatchCalls, 1);
  assert.equal(setup.costs.reserveCalls, 1);
  assert.equal(setup.costs.reserves.get(first.operation.id)?.status, 'active');
  assert.equal(setup.costs.actuals.has(first.operation.id), false);
});

test('dispatch timeout aborts the adapter signal and keeps the reserve uncertain', async () => {
  const setup = makeService({ dispatchTimeoutMs: 25 });
  let observedSignal: AbortSignal | undefined;
  setup.adapter.dispatchOutcome = async (dispatchCommand) => {
    observedSignal = dispatchCommand.signal;
    return new Promise<RecognitionDispatchOutcome>((_resolve, reject) => {
      dispatchCommand.signal.addEventListener(
        'abort',
        () => reject(new Error('adapter aborted')),
        { once: true },
      );
    });
  };

  const executed = await setup.service.execute(command());
  assert.equal(executed.kind, 'operation');
  assert.equal(executed.operation.state, 'uncertain');
  assert.equal(executed.operation.reconciliationStatus, 'pending');
  assert.equal(executed.operation.error?.code, 'ADAPTER_TIMEOUT');
  assert.equal(observedSignal?.aborted, true);
  assert.equal(
    setup.costs.reserves.get(executed.operation.id)?.status,
    'active',
  );

  const redelivered = await setup.service.execute(command());
  assert.equal(redelivered.kind, 'operation');
  assert.equal(redelivered.dispatch, 'reused');
  assert.equal(setup.adapter.dispatchCalls, 1);
});

test('dispatch timeout default is bounded and invalid values are rejected', () => {
  assert.ok(DEFAULT_RECOGNITION_DISPATCH_TIMEOUT_MS > 0);
  assert.ok(DEFAULT_RECOGNITION_DISPATCH_TIMEOUT_MS < 10 * 60_000);
  assert.throws(
    () => makeService({ dispatchTimeoutMs: 0 }),
    /dispatchTimeoutMs must be a positive safe integer/,
  );
  assert.throws(
    () => makeService({ dispatchTimeoutMs: 1.5 }),
    /dispatchTimeoutMs must be a positive safe integer/,
  );
});

test('fresh dispatched stays active while stale dispatch recovers without redispatch', async () => {
  let currentTime = new Date('2026-12-26T10:00:00Z');
  const setup = makeService({
    now: () => currentTime,
    dispatchTimeoutMs: 1_000,
  });
  const executed = await setup.service.execute(command());
  if (executed.kind !== 'operation') throw new Error('operation expected');
  const operationId = executed.operation.id;
  const dispatchCalls = setup.adapter.dispatchCalls;
  setup.operations.setState(operationId, 'dispatched');

  const fresh = await setup.service.execute(command());
  assert.equal(fresh.kind, 'operation');
  assert.equal(fresh.operation.state, 'dispatched');
  assert.equal(fresh.dispatch, 'reused');
  assert.equal(setup.adapter.dispatchCalls, dispatchCalls);
  await assert.rejects(
    setup.service.reconcile(operationId),
    (error: unknown) =>
      error instanceof RecognitionError &&
      error.code === 'RECOGNITION_OPERATION_NOT_RECONCILABLE',
  );

  currentTime = new Date(currentTime.getTime() + 1_001);
  const recovered = await setup.service.execute(command());
  assert.equal(recovered.kind, 'operation');
  assert.equal(recovered.operation.state, 'uncertain');
  assert.equal(recovered.operation.reconciliationStatus, 'pending');
  assert.equal(recovered.operation.error?.code, 'DISPATCH_LEASE_EXPIRED');
  assert.equal(recovered.dispatch, 'reused');
  assert.equal(setup.adapter.dispatchCalls, dispatchCalls);
  assert.equal(setup.costs.reserves.get(operationId)?.status, 'active');

  const reconciled = await setup.service.reconcile(operationId);
  assert.equal(reconciled.state, 'succeeded');
  assert.equal(reconciled.reconciliationStatus, 'completed');
  assert.equal(setup.adapter.reconcileCalls, 1);
  assert.equal(setup.adapter.dispatchCalls, dispatchCalls);
});

test('not-charged view follows the ledger and redelivery releases the reserve once', async () => {
  const setup = makeService();
  const executed = await setup.service.execute(command());
  if (executed.kind !== 'operation') throw new Error('operation expected');
  const operationId = executed.operation.id;
  setup.operations.setState(operationId, 'not_charged');

  const beforeRelease = await setup.service.get(operationId);
  assert.deepEqual(beforeRelease.expense, {
    state: 'reserved',
    currency: 'USD',
    estimateMicros: 1_234_567n,
    reserveMicros: 1_234_567n,
    actualMicros: null,
  });

  setup.operations.hideNextFindByRequest = true;
  const redelivered = await setup.service.execute(command());
  assert.equal(redelivered.kind, 'operation');
  assert.equal(redelivered.dispatch, 'reused');
  assert.equal(redelivered.operation.expense.state, 'released');
  assert.equal(redelivered.operation.expense.actualMicros, 0n);
  assert.equal(setup.costs.releaseCalls, 1);

  const afterRelease = await setup.service.get(operationId);
  assert.deepEqual(afterRelease.expense, {
    state: 'released',
    currency: 'USD',
    estimateMicros: 1_234_567n,
    reserveMicros: 1_234_567n,
    actualMicros: 0n,
  });

  await setup.service.execute(command());
  assert.equal(setup.costs.releaseCalls, 1);
  assert.equal(setup.adapter.dispatchCalls, 1);
});

test('adapter error explicitly classified as not sent releases the reserve', async () => {
  const setup = makeService();
  setup.adapter.dispatchOutcome = async () => {
    throw new RecognitionAdapterError(
      'CONNECTION_REFUSED',
      undefined,
      'not_sent',
    );
  };

  const executed = await setup.service.execute(command());
  assert.equal(executed.kind, 'operation');
  assert.equal(executed.operation.state, 'not_charged');
  assert.equal(executed.operation.reconciliationStatus, 'no_charge');
  assert.equal(executed.operation.providerRequestId, null);
  assert.deepEqual(executed.operation.error, { code: 'CONNECTION_REFUSED' });
  assert.deepEqual(executed.operation.expense, {
    state: 'released',
    currency: 'USD',
    estimateMicros: 1_234_567n,
    reserveMicros: 1_234_567n,
    actualMicros: 0n,
  });
  assert.equal(
    setup.costs.reserves.get(executed.operation.id)?.status,
    'released',
  );
  assert.equal(setup.costs.actuals.has(executed.operation.id), false);

  const redelivered = await setup.service.execute(command());
  assert.equal(redelivered.kind, 'operation');
  assert.equal(redelivered.dispatch, 'reused');
  assert.equal(setup.adapter.dispatchCalls, 1);
  assert.equal(setup.costs.releaseCalls, 1);
});

test('adapter returned not-sent outcome records no charge without settlement', async () => {
  const setup = makeService();
  setup.adapter.dispatchOutcome = async () => ({
    outcome: 'not_sent',
    errorCode: 'REQUEST_NOT_SENT',
  });

  const executed = await setup.service.execute(command());
  assert.equal(executed.kind, 'operation');
  assert.equal(executed.operation.state, 'not_charged');
  assert.equal(executed.operation.reconciliationStatus, 'no_charge');
  assert.deepEqual(executed.operation.error, { code: 'REQUEST_NOT_SENT' });
  assert.equal(executed.operation.expense.state, 'released');
  assert.equal(setup.costs.settleCalls, 0);
  assert.equal(setup.costs.releaseCalls, 1);
});

test('active dispatched operation cannot be reconciled before dispatch completes', async () => {
  const setup = makeService();
  setup.adapter.dispatchOutcome = async () => {
    throw new RecognitionAdapterError('ADAPTER_TIMEOUT');
  };
  let releaseDispatch: (() => void) | undefined;
  setup.adapter.dispatchGate = new Promise<void>((resolve) => {
    releaseDispatch = resolve;
  });

  const pending = setup.service.execute(command());
  await new Promise<void>((resolve) => setImmediate(resolve));
  const active = await setup.operations.findByRequest(
    'operator-1',
    'step-1/attempt-1',
  );
  assert.equal(active?.state, 'dispatched');
  if (!active) throw new Error('active operation expected');

  await assert.rejects(
    setup.service.reconcile(active.id),
    (error: unknown) =>
      error instanceof RecognitionError &&
      error.code === 'RECOGNITION_OPERATION_NOT_RECONCILABLE',
  );
  assert.equal(setup.adapter.reconcileCalls, 0);

  releaseDispatch?.();
  const completed = await pending;
  assert.equal(completed.kind, 'operation');
  const durable = await setup.service.get(active.id);
  assert.equal(durable.state, 'uncertain');
  assert.equal(durable.reconciliationStatus, 'pending');
});

test('reconciliation settles exactly once and ambiguous results retain the reserve', async () => {
  const setup = makeService();
  const executed = await setup.service.execute(command());
  assert.equal(executed.kind, 'operation');
  const id = executed.operation.id;

  setup.adapter.reconcileOutcome = async () => ({
    outcome: 'uncertain',
    providerRequestId: 'provider-request-1',
    errorCode: 'PROVIDER_PENDING',
  });
  const pending = await setup.service.reconcile(id);
  assert.equal(pending.state, 'uncertain');
  assert.equal(pending.reconciliationStatus, 'pending');
  assert.equal(
    (await setup.costs.findByOperation(id, 'reserve'))?.status,
    'active',
  );

  setup.adapter.reconcileOutcome = async () => ({
    outcome: 'charged',
    providerRequestId: 'provider-request-1',
    cost: { currency: 'USD', amountMicros: 1_100_001n },
  });
  const settled = await setup.service.reconcile(id);
  assert.equal(settled.state, 'succeeded');
  assert.equal(settled.reconciliationStatus, 'completed');
  assert.equal(settled.expense.state, 'charged');
  assert.equal(settled.expense.actualMicros, 1_100_001n);
  assert.equal(setup.costs.actuals.get(id)?.amountMicros, 1_100_001n);

  const repeated = await setup.service.reconcile(id);
  assert.deepEqual(repeated.expense, settled.expense);
  assert.equal(setup.adapter.reconcileCalls, 2);
  assert.equal(setup.costs.settleCalls, 1);
});

test('confirmed no-charge reconciliation releases the active reserve', async () => {
  const setup = makeService();
  const executed = await setup.service.execute(command());
  if (executed.kind !== 'operation') throw new Error('operation expected');
  setup.adapter.reconcileOutcome = async () => ({
    outcome: 'not_charged',
    providerRequestId: 'provider-request-1',
    reasonCode: 'NOT_BILLED',
  });

  const reconciled = await setup.service.reconcile(executed.operation.id);
  assert.equal(reconciled.state, 'not_charged');
  assert.equal(reconciled.reconciliationStatus, 'no_charge');
  assert.equal(reconciled.expense.state, 'released');
  assert.equal(reconciled.expense.actualMicros, 0n);
  assert.equal(
    (await setup.costs.findByOperation(executed.operation.id, 'reserve'))
      ?.status,
    'released',
  );
});

test('fully covered request uses cache without reserve or dispatch', async () => {
  const setup = makeService();
  setup.cache.records = [
    {
      id: 'cache-1',
      cacheKey: 'computed-below',
      coverage: [{ startMs: 0, endMs: 5_000 }],
      resultState: 'complete',
    },
  ];
  const planned = await setup.service.plan({
    workId: 'work-1',
    identity,
    intervals: [{ startMs: 1_000, endMs: 3_000 }],
    estimate: { currency: 'USD', amountMicros: 1_234_567n },
  });
  const record = setup.cache.records[0];
  if (!record) throw new Error('cache fixture missing');
  setup.cache.records = [{ ...record, cacheKey: planned.cacheKey }];

  const executed = await setup.service.execute(command());
  assert.equal(executed.kind, 'cache_hit');
  assert.deepEqual(executed.coverage.missingIntervals, []);
  assert.equal(setup.costs.reserveCalls, 0);
  assert.equal(setup.adapter.dispatchCalls, 0);
});

test('operation is durable before reserve failure and can resume without a second reserve', async () => {
  const failed = makeService();
  failed.costs.failReserve = true;
  await assert.rejects(failed.service.execute(command()), /budget denied/);
  assert.equal(failed.adapter.dispatchCalls, 0);
  assert.equal(failed.operations.createCalls, 1);
  assert.equal(failed.costs.reserveCalls, 1);
  assert.equal(failed.costs.reserves.size, 0);
  const prepared = await failed.operations.findByRequest(
    'operator-1',
    'step-1/attempt-1',
  );
  assert.equal(prepared?.state, 'prepared');

  failed.costs.failReserve = false;
  const resumed = await failed.service.execute(command());
  assert.equal(resumed.kind, 'operation');
  assert.equal(resumed.dispatch, 'attempted');
  assert.equal(resumed.operation.state, 'succeeded');
  assert.equal(failed.operations.createCalls, 1);
  assert.equal(failed.costs.reserves.size, 1);
  assert.equal(failed.adapter.dispatchCalls, 1);

  const unconfigured = makeService({ configured: false });
  await assert.rejects(
    unconfigured.service.execute(command({ budgetId: '' })),
    (error: unknown) =>
      error instanceof RecognitionError &&
      error.code === 'INVALID_RECOGNITION_REQUEST',
  );
  assert.equal(unconfigured.costs.reserveCalls, 0);
  assert.equal(unconfigured.adapter.dispatchCalls, 0);
});

test('operation storage failure never reserves budget', async () => {
  const setup = makeService();
  setup.operations.failCreatePrepared = true;
  await assert.rejects(
    setup.service.execute(command()),
    /operation storage failed/,
  );
  assert.equal(setup.costs.reserveCalls, 0);
  assert.equal(setup.costs.reserves.size, 0);
  assert.equal(setup.adapter.dispatchCalls, 0);
});

test('prepared operation resumes after a failed dispatch claim without a second reserve', async () => {
  const setup = makeService();
  setup.operations.failNextClaimDispatch = true;
  await assert.rejects(
    setup.service.execute(command()),
    /dispatch claim failed/,
  );
  assert.equal(setup.costs.reserves.size, 1);
  assert.equal(setup.adapter.dispatchCalls, 0);

  const resumed = await setup.service.execute(command());
  assert.equal(resumed.kind, 'operation');
  assert.equal(resumed.dispatch, 'attempted');
  assert.equal(resumed.operation.state, 'succeeded');
  assert.equal(setup.costs.reserveCalls, 2);
  assert.equal(setup.costs.reserves.size, 1);
  assert.equal(setup.adapter.dispatchCalls, 1);

  const redelivered = await setup.service.execute(command());
  assert.equal(redelivered.kind, 'operation');
  assert.equal(redelivered.dispatch, 'reused');
  assert.equal(setup.adapter.dispatchCalls, 1);
});

test('redelivery of non-prepared operations never calls adapter', async () => {
  for (const state of [
    'dispatched',
    'uncertain',
    'succeeded',
    'not_charged',
    'failed',
  ] as const) {
    const setup = makeService();
    const executed = await setup.service.execute(command());
    if (executed.kind !== 'operation') throw new Error('operation expected');
    setup.operations.setState(executed.operation.id, state);
    const callsBefore = setup.adapter.dispatchCalls;

    const redelivered = await setup.service.execute(command());
    assert.equal(redelivered.kind, 'operation');
    assert.equal(redelivered.operation.id, executed.operation.id);
    assert.equal(redelivered.dispatch, 'reused');
    assert.equal(setup.adapter.dispatchCalls, callsBefore);
  }
});

test('concurrent identical execution has one dispatch winner', async () => {
  const setup = makeService();
  let release: (() => void) | undefined;
  setup.adapter.dispatchGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = Promise.all([
    setup.service.execute(command()),
    setup.service.execute(command()),
  ]);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  release?.();
  const results = await pending;

  assert.equal(setup.adapter.dispatchCalls, 1);
  assert.equal(
    results.filter(
      (result) =>
        result.kind === 'operation' && result.dispatch === 'attempted',
    ).length,
    1,
  );
  const ids = results.map((result) =>
    result.kind === 'operation' ? result.operation.id : 'cache',
  );
  assert.equal(new Set(ids).size, 1);
});

test('manual timed import is available without a provider and does not touch costs', async () => {
  const setup = makeService({ configured: false });
  const imported = await setup.service.importManual({
    workId: 'work-1',
    actorId: 'operator-1',
    input: { format: 'srt', content: 'fixture' },
  });
  assert.deepEqual(imported, {
    transcriptId: 'manual-work-1-operator-1',
    revision: 1,
  });
  assert.equal(setup.costs.reserveCalls, 0);
  assert.equal(setup.adapter.dispatchCalls, 0);
});

test('same idempotency key with different request conflicts before dispatch', async () => {
  const setup = makeService();
  await setup.service.execute(command());
  await assert.rejects(
    setup.service.execute(
      command({ estimate: { currency: 'USD', amountMicros: 1_234_568n } }),
    ),
    (error: unknown) => error instanceof RecognitionIdempotencyConflictError,
  );
  assert.equal(setup.adapter.dispatchCalls, 1);
});

test('credential-like identities and options are rejected before persistence', async () => {
  const unsafeIdentities: Array<[string, TranscriptCacheIdentity]> = [
    [
      'endpoint query token',
      {
        ...identity,
        asr: {
          ...identity.asr,
          endpoint: 'https://api.deepgram.com/v1/listen?token=secret-value',
        },
      },
    ],
    [
      'endpoint userinfo',
      {
        ...identity,
        asr: {
          ...identity.asr,
          endpoint: 'https://user:password@api.deepgram.com/v1/listen',
        },
      },
    ],
    [
      'audioRef query secret',
      {
        ...identity,
        audioRef: 'artifact-audio-1:track-0?access_key=secret-value',
      },
    ],
    [
      'dangerous option key',
      {
        ...identity,
        asr: {
          ...identity.asr,
          options: { ...identity.asr.options, accessToken: 'secret-value' },
        },
      },
    ],
    [
      'bearer option value',
      {
        ...identity,
        asr: {
          ...identity.asr,
          options: {
            ...identity.asr.options,
            header_value: 'Bearer secret-value',
          },
        },
      },
    ],
  ];

  for (const [label, unsafeIdentity] of unsafeIdentities) {
    const setup = makeService();
    await assert.rejects(
      setup.service.execute(command({ identity: unsafeIdentity })),
      (error: unknown) => {
        assert.ok(error instanceof RecognitionError);
        assert.equal(error.code, 'INVALID_RECOGNITION_REQUEST');
        assert.equal(error.message.includes('secret-value'), false, label);
        return true;
      },
    );
    assert.equal(setup.operations.createCalls, 0);
    assert.equal(setup.costs.reserveCalls, 0);
    assert.equal(setup.adapter.dispatchCalls, 0);
  }
});

test('ordinary endpoint queries and ASR options remain valid', async () => {
  const setup = makeService();
  const executed = await setup.service.execute(
    command({
      identity: {
        ...identity,
        asr: {
          ...identity.asr,
          endpoint:
            'https://api.deepgram.com/v1/listen?model=nova-3&language=ru&tag=operation-1',
          options: {
            smart_format: true,
            utterances: true,
            utt_split: 0.8,
            mip_opt_out: true,
          },
        },
      },
    }),
  );
  assert.equal(executed.kind, 'operation');
  assert.equal(setup.adapter.dispatchCalls, 1);
});
