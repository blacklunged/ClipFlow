import { createHash } from 'node:crypto';
import { canonicalJsonObject } from '../costs/fingerprint.js';
import { validateAmountMicros, validateCurrency } from '../costs/money.js';
import {
  buildTranscriptCacheKey,
  lookupTranscriptCoverage,
  type TranscriptCoverageLookupResult,
  type TranscriptTimeRange,
} from './cache-coverage.js';
import {
  type CompleteRecognitionDispatchInput,
  type ExecuteRecognitionCommand,
  type PreparedRecognitionOperation,
  RecognitionAdapterError,
  type RecognitionCachePort,
  type RecognitionCostPort,
  type RecognitionDispatchCommand,
  type RecognitionDispatchPort,
  RecognitionError,
  type RecognitionExecutionResult,
  RecognitionIdempotencyConflictError,
  type RecognitionManualImportCommand,
  type RecognitionManualImportResult,
  type RecognitionMoney,
  type RecognitionOperationRecord,
  type RecognitionOperationRepository,
  type RecognitionOperationView,
  type RecognitionPlan,
  type RecognitionPlanInput,
  type RecognitionReconciliationCommand,
  type RecognitionReconciliationOutcome,
  type RecognitionReconciliationPort,
  type RecognitionResultRef,
} from './recognition-types.js';
import type { TranscriptionService } from './service.js';

const identifierLimit = 128;
const providerRequestIdLimit = 256;
const errorCodePattern = /^[A-Z][A-Z0-9_]{0,63}$/;
export const DEFAULT_RECOGNITION_DISPATCH_TIMEOUT_MS = 5 * 60_000;

export interface RecognitionServiceOptions {
  readonly operations: RecognitionOperationRepository;
  readonly cache: RecognitionCachePort;
  readonly costs: RecognitionCostPort;
  readonly transcription: Pick<TranscriptionService, 'import'>;
  readonly dispatch?: RecognitionDispatchPort;
  readonly reconciliation?: RecognitionReconciliationPort;
  readonly dispatchTimeoutMs?: number;
  readonly now?: () => Date;
}

function dispatchTimeoutMs(value: number | undefined): number {
  const resolved = value ?? DEFAULT_RECOGNITION_DISPATCH_TIMEOUT_MS;
  if (!Number.isSafeInteger(resolved) || resolved <= 0)
    throw new RangeError('dispatchTimeoutMs must be a positive safe integer');
  return resolved;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function invalid(field: string): never {
  throw new RecognitionError('INVALID_RECOGNITION_REQUEST', field);
}

function requiredIdentifier(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > identifierLimit ||
    hasControlCharacters(value)
  )
    invalid(field);
  return value;
}

function optionalIdentifier(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return requiredIdentifier(value, field);
}

function validateMoney(value: unknown, field: string): RecognitionMoney {
  if (!isRecord(value)) invalid(field);
  try {
    return {
      currency: validateCurrency(value.currency, `${field}.currency`),
      amountMicros: validateAmountMicros(
        value.amountMicros,
        `${field}.amountMicros`,
      ),
    };
  } catch {
    return invalid(field);
  }
}

function providerRequestId(value: unknown, field = 'providerRequestId') {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > providerRequestIdLimit ||
    hasControlCharacters(value)
  )
    invalid(field);
  return value;
}

function optionalProviderRequestId(value: unknown): string | null {
  try {
    return providerRequestId(value);
  } catch {
    return null;
  }
}

function safeErrorCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && errorCodePattern.test(value)
    ? value
    : fallback;
}

function unsafeErrorCode(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || !errorCodePattern.test(value))
    return fallback;
  return value;
}

function resultRef(value: unknown): RecognitionResultRef {
  if (!isRecord(value)) invalid('resultRef');
  const transcriptId = requiredIdentifier(
    value.transcriptId,
    'resultRef.transcriptId',
  );
  if (
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1
  )
    invalid('resultRef.revision');
  return { transcriptId, revision: value.revision };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function operationIdFor(actorId: string, requestKey: string): string {
  return `recognition-${sha256(`v1\0${actorId}\0${requestKey}`)}`;
}

function normalizedSnapshot(input: RecognitionPlanInput) {
  const estimate = validateMoney(input.estimate, 'estimate');
  try {
    buildTranscriptCacheKey(input.identity);
  } catch {
    invalid('identity');
  }
  return {
    identity: {
      sourceArtifactId: input.identity.sourceArtifactId,
      sourceSha256: input.identity.sourceSha256,
      audioRef: input.identity.audioRef,
      trackIndex: input.identity.trackIndex,
      streamIndex: input.identity.streamIndex,
      language: input.identity.language,
      contractVersion: input.identity.contractVersion,
      normalizationVersion: input.identity.normalizationVersion,
      asr: {
        provider: input.identity.asr.provider,
        endpoint: input.identity.asr.endpoint,
        model: input.identity.asr.model,
        options: input.identity.asr.options,
      },
    },
    intervals: input.intervals.map((range) => ({
      startMs: range.startMs,
      endMs: range.endMs,
    })),
    estimate,
  } as const;
}

function requestFingerprint(input: {
  actorId: string;
  workId: string | null;
  pipelineStepId: string | null;
  pipelineAttemptId: string | null;
  requestKey: string;
  budgetId: string;
  snapshot: ReturnType<typeof normalizedSnapshot>;
}): string {
  try {
    const canonical = canonicalJsonObject(
      {
        version: 1,
        actorId: input.actorId,
        workId: input.workId,
        pipelineStepId: input.pipelineStepId,
        pipelineAttemptId: input.pipelineAttemptId,
        requestKey: input.requestKey,
        budgetId: input.budgetId,
        identity: input.snapshot.identity,
        intervals: input.snapshot.intervals,
        estimate: {
          currency: input.snapshot.estimate.currency,
          amountMicros: input.snapshot.estimate.amountMicros.toString(),
        },
      },
      'request',
    );
    return sha256(canonical);
  } catch {
    return invalid('request');
  }
}

function planFromLookup(
  lookup: TranscriptCoverageLookupResult,
  input: RecognitionPlanInput,
  providerConfigured: boolean,
): RecognitionPlan {
  return {
    cacheKey: lookup.cacheKey,
    cacheHit: lookup.cacheHit,
    requestedIntervals: lookup.requestedIntervals,
    coveredIntervals: lookup.coveredIntervals,
    missingIntervals: lookup.missingIntervals,
    matchingRecordIds: lookup.matchingRecords.map((record) => record.id),
    estimate: validateMoney(input.estimate, 'estimate'),
    providerConfigured,
    manualImportAvailable:
      input.workId !== undefined && input.workId.trim().length > 0,
  };
}

export class RecognitionService {
  private readonly dispatchTimeoutMs: number;
  private readonly now: () => Date;

  constructor(private readonly options: RecognitionServiceOptions) {
    this.dispatchTimeoutMs = dispatchTimeoutMs(options.dispatchTimeoutMs);
    this.now = options.now ?? (() => new Date());
  }

  isProviderAvailable(): boolean {
    return this.providerConfigured();
  }

  async plan(input: RecognitionPlanInput): Promise<RecognitionPlan> {
    const records = await this.options.cache.listRecords(input.identity);
    const lookup = lookupTranscriptCoverage({
      identity: input.identity,
      intervals: input.intervals,
      records,
    });
    return planFromLookup(lookup, input, this.providerConfigured());
  }

  async execute(
    command: ExecuteRecognitionCommand,
  ): Promise<RecognitionExecutionResult> {
    const actorId = requiredIdentifier(command.actorId, 'actorId');
    const idempotencyKey = requiredIdentifier(
      command.idempotencyKey,
      'idempotencyKey',
    );
    const budgetId = requiredIdentifier(command.budgetId, 'budgetId');
    const workId = optionalIdentifier(command.workId, 'workId');
    const pipelineStepId = optionalIdentifier(
      command.pipelineStepId,
      'pipelineStepId',
    );
    const pipelineAttemptId = optionalIdentifier(
      command.pipelineAttemptId,
      'pipelineAttemptId',
    );
    const snapshot = normalizedSnapshot(command);
    const fingerprint = requestFingerprint({
      actorId,
      workId,
      pipelineStepId,
      pipelineAttemptId,
      requestKey: idempotencyKey,
      budgetId,
      snapshot,
    });
    const operationId = operationIdFor(actorId, idempotencyKey);

    const existing = await this.options.operations.findByRequest(
      actorId,
      idempotencyKey,
    );
    if (existing) {
      if (existing.requestFingerprint !== fingerprint)
        throw new RecognitionIdempotencyConflictError(existing.id);
      return this.existingOperation(existing, false);
    }

    const plan = await this.plan({
      ...command,
      ...(workId === null ? {} : { workId }),
    });
    if (plan.missingIntervals.length === 0) {
      return { kind: 'cache_hit', operation: null, coverage: plan };
    }
    if (!this.providerConfigured())
      throw new RecognitionError('RECOGNITION_PROVIDER_NOT_CONFIGURED');

    const prepared: PreparedRecognitionOperation = {
      id: operationId,
      actorId,
      workId,
      pipelineStepId,
      pipelineAttemptId,
      requestKey: idempotencyKey,
      requestFingerprint: fingerprint,
      budgetId,
      request: { ...snapshot, intervals: plan.missingIntervals },
    };
    const inserted = await this.options.operations.createPrepared(prepared);
    if (inserted.operation.requestFingerprint !== fingerprint)
      throw new RecognitionIdempotencyConflictError(inserted.operation.id);
    return this.existingOperation(inserted.operation, inserted.created);
  }

  async get(operationId: string): Promise<RecognitionOperationView> {
    const id = requiredIdentifier(operationId, 'operationId');
    const operation = await this.options.operations.get(id);
    if (!operation)
      throw new RecognitionError('RECOGNITION_OPERATION_NOT_FOUND');
    return this.view(operation);
  }

  async reconcile(operationId: string): Promise<RecognitionOperationView> {
    let operation = await this.options.operations.get(
      requiredIdentifier(operationId, 'operationId'),
    );
    if (!operation)
      throw new RecognitionError('RECOGNITION_OPERATION_NOT_FOUND');
    if (operation.state === 'dispatched')
      operation = await this.recoverStaleDispatch(operation);
    if (
      operation.reconciliationStatus === 'completed' ||
      operation.reconciliationStatus === 'no_charge'
    ) {
      if (operation.state === 'not_charged')
        await this.ensureNotChargedReserveReleased(operation);
      return this.view(operation);
    }
    if (operation.state !== 'uncertain' && operation.state !== 'succeeded')
      throw new RecognitionError(
        'RECOGNITION_OPERATION_NOT_RECONCILABLE',
        'state',
      );

    const reconciliation = this.options.reconciliation;
    if (!reconciliation)
      throw new RecognitionError('RECOGNITION_PROVIDER_NOT_CONFIGURED');

    let outcome: RecognitionReconciliationOutcome;
    let observedProviderRequestId: string | null = null;
    try {
      const raw = await reconciliation.reconcile(
        this.reconciliationCommand(operation),
      );
      observedProviderRequestId = optionalProviderRequestId(
        isRecord(raw) ? raw.providerRequestId : undefined,
      );
      outcome = this.validateReconciliationOutcome(raw);
    } catch (error) {
      const errorCode =
        error instanceof RecognitionAdapterError
          ? unsafeErrorCode(error.code, 'RECONCILIATION_UNCERTAIN')
          : error instanceof RecognitionError
            ? 'RECONCILIATION_RESPONSE_INVALID'
            : 'RECONCILIATION_UNCERTAIN';
      const providerId =
        error instanceof RecognitionAdapterError
          ? optionalProviderRequestId(error.providerRequestId)
          : observedProviderRequestId;
      await this.options.operations.completeReconciliation({
        operationId: operation.id,
        state: 'uncertain',
        reconciliationStatus: 'pending',
        providerRequestId: providerId,
        actualMicros: null,
        errorCode,
      });
      return this.get(operation.id);
    }

    observedProviderRequestId = providerRequestId(outcome.providerRequestId);
    if (outcome.outcome === 'charged') {
      const cost = validateMoney(outcome.cost, 'cost');
      const expectedCurrency = operation.request.estimate.currency;
      if (cost.currency !== expectedCurrency)
        throw new RecognitionError(
          'RECOGNITION_COST_MISMATCH',
          'cost.currency',
        );
      await this.options.costs.settle({
        operationId: operation.id,
        actorId: operation.actorId,
        currency: cost.currency,
        amountMicros: cost.amountMicros,
        workId: operation.workId,
        pipelineAttemptId: operation.pipelineAttemptId,
        evidence: {
          source: 'provider-reconciliation',
          providerRequestId:
            observedProviderRequestId ?? operation.providerRequestId,
        },
        metadata: {
          provider: operation.request.identity.asr.provider,
          model: operation.request.identity.asr.model,
        },
      });
      await this.options.operations.completeReconciliation({
        operationId: operation.id,
        state: 'succeeded',
        reconciliationStatus: 'completed',
        providerRequestId: observedProviderRequestId,
        actualMicros: cost.amountMicros,
        errorCode: null,
      });
    } else if (outcome.outcome === 'not_charged') {
      await this.options.costs.release({
        operationId: operation.id,
        actorId: operation.actorId,
        reason: 'provider confirmed no charge',
        evidence: {
          source: 'provider-reconciliation',
          providerRequestId:
            observedProviderRequestId ?? operation.providerRequestId,
          reasonCode: safeErrorCode(outcome.reasonCode, 'PROVIDER_NO_CHARGE'),
        },
        metadata: {
          provider: operation.request.identity.asr.provider,
          model: operation.request.identity.asr.model,
        },
      });
      await this.options.operations.completeReconciliation({
        operationId: operation.id,
        state: 'not_charged',
        reconciliationStatus: 'no_charge',
        providerRequestId: observedProviderRequestId,
        actualMicros: null,
        errorCode: null,
      });
    } else {
      await this.options.operations.completeReconciliation({
        operationId: operation.id,
        state: 'uncertain',
        reconciliationStatus: 'pending',
        providerRequestId: observedProviderRequestId,
        actualMicros: null,
        errorCode: safeErrorCode(
          outcome.errorCode,
          'PROVIDER_CHARGE_UNCERTAIN',
        ),
      });
    }
    return this.get(operation.id);
  }

  private async resumePrepared(
    operation: RecognitionOperationRecord,
    created: boolean,
  ): Promise<RecognitionExecutionResult> {
    const dispatch = this.options.dispatch;
    if (!this.providerConfigured() || !dispatch)
      throw new RecognitionError('RECOGNITION_PROVIDER_NOT_CONFIGURED');

    const cacheKey = buildTranscriptCacheKey(operation.request.identity);
    await this.options.costs.reserve({
      operationId: operation.id,
      actorId: operation.actorId,
      currency: operation.request.estimate.currency,
      amountMicros: operation.request.estimate.amountMicros,
      budgetId: operation.budgetId,
      workId: operation.workId,
      pipelineAttemptId: operation.pipelineAttemptId,
      evidence: { source: 'recognition-estimate', cacheKey },
      metadata: {
        provider: operation.request.identity.asr.provider,
        model: operation.request.identity.asr.model,
        language: operation.request.identity.language,
      },
    });

    const claimed = await this.options.operations.claimDispatch(operation.id);
    if (!claimed) {
      const current = await this.options.operations.get(operation.id);
      if (!current)
        throw new RecognitionError('RECOGNITION_OPERATION_NOT_FOUND');
      return this.existingOperation(current, created);
    }

    let completion: CompleteRecognitionDispatchInput;
    let observedProviderRequestId: string | null = null;
    try {
      const dispatched = await this.dispatchWithTimeout(dispatch, claimed);
      if (dispatched.kind === 'timeout')
        throw new RecognitionAdapterError('ADAPTER_TIMEOUT');
      if (dispatched.kind === 'error') throw dispatched.error;
      const raw: unknown = dispatched.value;
      observedProviderRequestId = optionalProviderRequestId(
        isRecord(raw) ? raw.providerRequestId : undefined,
      );
      completion = this.validateDispatchOutcome(claimed.id, raw);
    } catch (error) {
      const notSent =
        error instanceof RecognitionAdapterError &&
        error.delivery === 'not_sent';
      completion = {
        operationId: claimed.id,
        state: notSent ? 'not_charged' : 'uncertain',
        providerRequestId: notSent
          ? null
          : error instanceof RecognitionAdapterError
            ? optionalProviderRequestId(error.providerRequestId)
            : observedProviderRequestId,
        resultRef: null,
        errorCode:
          error instanceof RecognitionAdapterError
            ? unsafeErrorCode(
                error.code,
                notSent ? 'ADAPTER_NOT_SENT' : 'ADAPTER_OUTCOME_UNCERTAIN',
              )
            : 'ADAPTER_OUTCOME_UNCERTAIN',
      };
    }

    await this.options.operations.completeDispatch(completion);
    const completed = await this.options.operations.get(claimed.id);
    if (!completed)
      throw new RecognitionError('RECOGNITION_OPERATION_NOT_FOUND');
    if (completed.state === 'not_charged')
      await this.ensureNotChargedReserveReleased(completed);
    return {
      kind: 'operation',
      operation: await this.view(completed),
      created,
      dispatch: 'attempted',
    };
  }

  private async existingOperation(
    operation: RecognitionOperationRecord,
    created: boolean,
  ): Promise<RecognitionExecutionResult> {
    if (operation.state === 'prepared')
      return this.resumePrepared(operation, created);
    if (operation.state === 'dispatched')
      return this.reusedOperation(
        await this.recoverStaleDispatch(operation),
        created,
      );
    return this.reusedOperation(operation, created);
  }

  private async recoverStaleDispatch(
    operation: RecognitionOperationRecord,
  ): Promise<RecognitionOperationRecord> {
    const staleBefore = new Date(this.now().getTime() - this.dispatchTimeoutMs);
    const recovered = await this.options.operations.recoverStaleDispatch(
      operation.id,
      staleBefore,
    );
    if (recovered) return recovered;
    const current = await this.options.operations.get(operation.id);
    if (!current) throw new RecognitionError('RECOGNITION_OPERATION_NOT_FOUND');
    return current;
  }

  private async dispatchWithTimeout(
    dispatch: RecognitionDispatchPort,
    operation: RecognitionOperationRecord,
  ): Promise<
    | { readonly kind: 'returned'; readonly value: unknown }
    | { readonly kind: 'error'; readonly error: unknown }
    | { readonly kind: 'timeout' }
  > {
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ readonly kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve({ kind: 'timeout' });
      }, this.dispatchTimeoutMs);
    });
    const dispatched = Promise.resolve()
      .then(() =>
        dispatch.dispatch(
          this.dispatchCommand(
            operation,
            operation.request.intervals,
            controller.signal,
          ),
        ),
      )
      .then(
        (value) =>
          timedOut
            ? ({ kind: 'timeout' } as const)
            : ({ kind: 'returned', value } as const),
        (error) =>
          timedOut
            ? ({ kind: 'timeout' } as const)
            : ({ kind: 'error', error } as const),
      );
    try {
      return await Promise.race([dispatched, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async reusedOperation(
    operation: RecognitionOperationRecord,
    created: boolean,
  ): Promise<RecognitionExecutionResult> {
    if (operation.state === 'not_charged')
      await this.ensureNotChargedReserveReleased(operation);
    return {
      kind: 'operation',
      operation: await this.view(operation),
      created,
      dispatch: 'reused',
    };
  }

  private async ensureNotChargedReserveReleased(
    operation: RecognitionOperationRecord,
  ): Promise<void> {
    if (operation.state !== 'not_charged') return;
    const reserve = await this.options.costs.findByOperation(
      operation.id,
      'reserve',
    );
    if (reserve?.status !== 'active') return;
    await this.options.costs.release({
      operationId: operation.id,
      actorId: operation.actorId,
      reason: 'provider adapter confirmed no dispatch',
      evidence: {
        source: 'recognition-dispatch',
        reasonCode: operation.errorCode ?? 'ADAPTER_NOT_SENT',
      },
      metadata: {
        provider: operation.request.identity.asr.provider,
        model: operation.request.identity.asr.model,
      },
    });
  }

  async importManual(
    command: RecognitionManualImportCommand,
  ): Promise<RecognitionManualImportResult> {
    if (
      typeof command.workId !== 'string' ||
      command.workId.trim().length === 0 ||
      typeof command.actorId !== 'string' ||
      command.actorId.trim().length === 0
    )
      throw new RecognitionError('INVALID_RECOGNITION_REQUEST', 'manualImport');
    const transcript = await this.options.transcription.import(
      command.workId,
      command.actorId,
      command.input,
    );
    return { transcriptId: transcript.id, revision: transcript.revision };
  }

  private providerConfigured(): boolean {
    return (
      this.options.dispatch !== undefined &&
      this.options.reconciliation !== undefined
    );
  }

  private dispatchCommand(
    operation: RecognitionOperationRecord,
    intervals: readonly TranscriptTimeRange[],
    signal: AbortSignal,
  ): RecognitionDispatchCommand {
    return {
      operationId: operation.id,
      tag: operation.id,
      requestKey: operation.requestKey,
      identity: operation.request.identity,
      intervals,
      estimate: operation.request.estimate,
      signal,
    };
  }

  private reconciliationCommand(
    operation: RecognitionOperationRecord,
  ): RecognitionReconciliationCommand {
    return {
      operationId: operation.id,
      tag: operation.id,
      providerRequestId: operation.providerRequestId,
      requestKey: operation.requestKey,
      asr: operation.request.identity.asr,
    };
  }

  private validateDispatchOutcome(
    operationId: string,
    value: unknown,
  ): CompleteRecognitionDispatchInput {
    if (
      !isRecord(value) ||
      !['completed', 'uncertain', 'not_sent'].includes(String(value.outcome))
    )
      throw new RecognitionError('RECOGNITION_ADAPTER_RESPONSE_INVALID');
    const provider = providerRequestId(value.providerRequestId);
    if (value.outcome === 'uncertain') {
      return {
        operationId,
        state: 'uncertain',
        providerRequestId: provider,
        resultRef: null,
        errorCode: safeErrorCode(value.errorCode, 'ADAPTER_OUTCOME_UNCERTAIN'),
      };
    }
    if (value.outcome === 'not_sent') {
      return {
        operationId,
        state: 'not_charged',
        providerRequestId: null,
        resultRef: null,
        errorCode: safeErrorCode(value.errorCode, 'ADAPTER_NOT_SENT'),
      };
    }
    return {
      operationId,
      state: 'succeeded',
      providerRequestId: provider,
      resultRef:
        value.resultRef === undefined ? null : resultRef(value.resultRef),
      errorCode: null,
    };
  }

  private validateReconciliationOutcome(
    value: unknown,
  ): RecognitionReconciliationOutcome {
    if (
      !isRecord(value) ||
      !['charged', 'not_charged', 'uncertain'].includes(String(value.outcome))
    )
      throw new RecognitionError('RECOGNITION_ADAPTER_RESPONSE_INVALID');
    if (value.outcome === 'charged') {
      return {
        outcome: 'charged',
        providerRequestId:
          providerRequestId(value.providerRequestId) ?? undefined,
        cost: validateMoney(value.cost, 'cost'),
      };
    }
    if (value.outcome === 'not_charged') {
      return {
        outcome: 'not_charged',
        providerRequestId:
          providerRequestId(value.providerRequestId) ?? undefined,
        reasonCode: safeErrorCode(value.reasonCode, 'PROVIDER_NO_CHARGE'),
      };
    }
    return {
      outcome: 'uncertain',
      providerRequestId:
        providerRequestId(value.providerRequestId) ?? undefined,
      errorCode: safeErrorCode(value.errorCode, 'PROVIDER_CHARGE_UNCERTAIN'),
    };
  }

  private async view(
    operation: RecognitionOperationRecord,
  ): Promise<RecognitionOperationView> {
    const [reserve, actual] = await Promise.all([
      this.options.costs.findByOperation(operation.id, 'reserve'),
      this.options.costs.findByOperation(operation.id, 'actual'),
    ]);
    const reserveStatus = reserve?.status;
    const expenseState = actual
      ? 'charged'
      : reserveStatus === 'active'
        ? 'reserved'
        : reserveStatus === 'released'
          ? 'released'
          : 'unknown';
    const actualMicros = actual
      ? actual.amountMicros
      : expenseState === 'released'
        ? 0n
        : null;
    return {
      id: operation.id,
      actorId: operation.actorId,
      workId: operation.workId,
      pipelineStepId: operation.pipelineStepId,
      pipelineAttemptId: operation.pipelineAttemptId,
      requestKey: operation.requestKey,
      provider: operation.request.identity.asr.provider,
      model: operation.request.identity.asr.model,
      providerRequestId: operation.providerRequestId,
      state: operation.state,
      reconciliationStatus: operation.reconciliationStatus,
      expense: {
        state: expenseState,
        currency: operation.request.estimate.currency,
        estimateMicros: operation.request.estimate.amountMicros,
        reserveMicros: reserve?.amountMicros ?? null,
        actualMicros,
      },
      error:
        operation.errorCode === null ? null : { code: operation.errorCode },
      resultRef: operation.resultRef,
      manualImportAvailable: operation.workId !== null,
      createdAt: operation.createdAt,
      updatedAt: operation.updatedAt,
      dispatchedAt: operation.dispatchedAt,
      reconciledAt: operation.reconciledAt,
    };
  }
}
