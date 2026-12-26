import type { CostJsonObject } from '../costs/types.js';
import type {
  TranscriptAsrIdentity,
  TranscriptCacheIdentity,
  TranscriptCacheRecord,
  TranscriptTimeRange,
} from './cache-coverage.js';

export type RecognitionOperationState =
  | 'prepared'
  | 'dispatched'
  | 'uncertain'
  | 'succeeded'
  | 'not_charged'
  | 'failed';

export type RecognitionReconciliationStatus =
  'not_required' | 'pending' | 'completed' | 'no_charge';

export interface RecognitionMoney {
  readonly currency: string;
  readonly amountMicros: bigint;
}

export interface RecognitionResultRef {
  readonly transcriptId: string;
  readonly revision: number;
}

export interface RecognitionRequestSnapshot {
  readonly identity: TranscriptCacheIdentity;
  readonly intervals: readonly TranscriptTimeRange[];
  readonly estimate: RecognitionMoney;
}

export interface RecognitionOperationRecord {
  readonly id: string;
  readonly actorId: string;
  readonly workId: string | null;
  readonly pipelineStepId: string | null;
  readonly pipelineAttemptId: string | null;
  readonly requestKey: string;
  readonly requestFingerprint: string;
  readonly budgetId: string;
  readonly request: RecognitionRequestSnapshot;
  readonly state: RecognitionOperationState;
  readonly reconciliationStatus: RecognitionReconciliationStatus;
  readonly providerRequestId: string | null;
  readonly actualMicros: bigint | null;
  readonly resultRef: RecognitionResultRef | null;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly dispatchedAt: string | null;
  readonly reconciledAt: string | null;
}

export interface PreparedRecognitionOperation {
  readonly id: string;
  readonly actorId: string;
  readonly workId: string | null;
  readonly pipelineStepId: string | null;
  readonly pipelineAttemptId: string | null;
  readonly requestKey: string;
  readonly requestFingerprint: string;
  readonly budgetId: string;
  readonly request: RecognitionRequestSnapshot;
}

export interface CompleteRecognitionDispatchInput {
  readonly operationId: string;
  readonly state: 'succeeded' | 'uncertain' | 'not_charged';
  readonly providerRequestId: string | null;
  readonly resultRef: RecognitionResultRef | null;
  readonly errorCode: string | null;
}

export interface CompleteRecognitionReconciliationInput {
  readonly operationId: string;
  readonly state: 'succeeded' | 'not_charged' | 'uncertain';
  readonly reconciliationStatus: 'completed' | 'no_charge' | 'pending';
  readonly providerRequestId: string | null;
  readonly actualMicros: bigint | null;
  readonly errorCode: string | null;
}

export interface RecognitionOperationRepository {
  createPrepared(
    operation: PreparedRecognitionOperation,
  ): Promise<{ operation: RecognitionOperationRecord; created: boolean }>;
  findByRequest(
    actorId: string,
    requestKey: string,
  ): Promise<RecognitionOperationRecord | undefined>;
  get(operationId: string): Promise<RecognitionOperationRecord | undefined>;
  claimDispatch(
    operationId: string,
  ): Promise<RecognitionOperationRecord | undefined>;
  recoverStaleDispatch(
    operationId: string,
    staleBefore: Date,
  ): Promise<RecognitionOperationRecord | undefined>;
  completeDispatch(
    input: CompleteRecognitionDispatchInput,
  ): Promise<RecognitionOperationRecord | undefined>;
  completeReconciliation(
    input: CompleteRecognitionReconciliationInput,
  ): Promise<RecognitionOperationRecord | undefined>;
}

export interface RecognitionCachePort {
  listRecords(
    identity: TranscriptCacheIdentity,
  ): Promise<readonly TranscriptCacheRecord[]>;
}

export interface RecognitionPlanInput {
  readonly workId?: string;
  readonly identity: TranscriptCacheIdentity;
  readonly intervals: readonly TranscriptTimeRange[];
  readonly estimate: RecognitionMoney;
}

export interface RecognitionPlan {
  readonly cacheKey: string;
  readonly cacheHit: boolean;
  readonly requestedIntervals: readonly TranscriptTimeRange[];
  readonly coveredIntervals: readonly TranscriptTimeRange[];
  readonly missingIntervals: readonly TranscriptTimeRange[];
  readonly matchingRecordIds: readonly string[];
  readonly estimate: RecognitionMoney;
  readonly providerConfigured: boolean;
  readonly manualImportAvailable: boolean;
}

export interface ExecuteRecognitionCommand extends RecognitionPlanInput {
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly budgetId: string;
  readonly pipelineStepId?: string;
  readonly pipelineAttemptId?: string;
}

export interface RecognitionDispatchCommand {
  readonly operationId: string;
  readonly tag: string;
  readonly requestKey: string;
  readonly identity: TranscriptCacheIdentity;
  readonly intervals: readonly TranscriptTimeRange[];
  readonly estimate: RecognitionMoney;
  readonly signal: AbortSignal;
}

export type RecognitionDispatchOutcome =
  | {
      readonly outcome: 'completed';
      readonly providerRequestId?: string;
      readonly resultRef?: RecognitionResultRef;
    }
  | {
      readonly outcome: 'uncertain';
      readonly providerRequestId?: string;
      readonly errorCode?: string;
    }
  | {
      readonly outcome: 'not_sent';
      readonly errorCode?: string;
    };

export type RecognitionDispatchDelivery = 'not_sent' | 'uncertain';

export interface RecognitionDispatchPort {
  dispatch(
    command: RecognitionDispatchCommand,
  ): Promise<RecognitionDispatchOutcome>;
}

export interface RecognitionReconciliationCommand {
  readonly operationId: string;
  readonly tag: string;
  readonly providerRequestId: string | null;
  readonly requestKey: string;
  readonly asr: TranscriptAsrIdentity;
}

export type RecognitionReconciliationOutcome =
  | {
      readonly outcome: 'charged';
      readonly providerRequestId?: string;
      readonly cost: RecognitionMoney;
    }
  | {
      readonly outcome: 'not_charged';
      readonly providerRequestId?: string;
      readonly reasonCode?: string;
    }
  | {
      readonly outcome: 'uncertain';
      readonly providerRequestId?: string;
      readonly errorCode?: string;
    };

export interface RecognitionReconciliationPort {
  reconcile(
    command: RecognitionReconciliationCommand,
  ): Promise<RecognitionReconciliationOutcome>;
}

export interface RecognitionExpenseView {
  readonly state: 'reserved' | 'charged' | 'released' | 'unknown';
  readonly currency: string;
  readonly estimateMicros: bigint;
  readonly reserveMicros: bigint | null;
  readonly actualMicros: bigint | null;
}

export interface RecognitionOperationView {
  readonly id: string;
  readonly actorId: string;
  readonly workId: string | null;
  readonly pipelineStepId: string | null;
  readonly pipelineAttemptId: string | null;
  readonly requestKey: string;
  readonly provider: string;
  readonly model: string;
  readonly providerRequestId: string | null;
  readonly state: RecognitionOperationState;
  readonly reconciliationStatus: RecognitionReconciliationStatus;
  readonly expense: RecognitionExpenseView;
  readonly error: { readonly code: string } | null;
  readonly resultRef: RecognitionResultRef | null;
  readonly manualImportAvailable: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly dispatchedAt: string | null;
  readonly reconciledAt: string | null;
}

export type RecognitionExecutionResult =
  | {
      readonly kind: 'cache_hit';
      readonly operation: null;
      readonly coverage: RecognitionPlan;
    }
  | {
      readonly kind: 'operation';
      readonly operation: RecognitionOperationView;
      readonly created: boolean;
      readonly dispatch: 'attempted' | 'reused';
    };

export interface RecognitionManualImportCommand {
  readonly workId: string;
  readonly actorId: string;
  readonly input: unknown;
}

export interface RecognitionManualImportResult {
  readonly transcriptId: string;
  readonly revision: number;
}

export interface RecognitionCostEntry {
  readonly status: 'recorded' | 'active' | 'settled' | 'released';
  readonly currency: string;
  readonly amountMicros: bigint;
}

export interface RecognitionCostPort {
  reserve(input: {
    readonly operationId: string;
    readonly actorId: string;
    readonly currency: string;
    readonly amountMicros: bigint;
    readonly budgetId?: string | null;
    readonly workId?: string | null;
    readonly pipelineAttemptId?: string | null;
    readonly evidence?: CostJsonObject;
    readonly metadata?: CostJsonObject;
  }): Promise<{
    readonly entry: RecognitionCostEntry;
    readonly reused: boolean;
  }>;
  settle(input: {
    readonly operationId: string;
    readonly actorId: string;
    readonly currency: string;
    readonly amountMicros: bigint;
    readonly workId?: string | null;
    readonly pipelineAttemptId?: string | null;
    readonly evidence?: CostJsonObject;
    readonly metadata?: CostJsonObject;
  }): Promise<{
    readonly entry: RecognitionCostEntry;
    readonly reused: boolean;
  }>;
  release(input: {
    readonly operationId: string;
    readonly actorId: string;
    readonly reason: string;
    readonly evidence?: CostJsonObject;
    readonly metadata?: CostJsonObject;
  }): Promise<{
    readonly reserve: RecognitionCostEntry;
    readonly reused: boolean;
  }>;
  findByOperation(
    operationId: string,
    kind: 'reserve' | 'actual',
  ): Promise<RecognitionCostEntry | undefined>;
}

export type RecognitionErrorCode =
  | 'INVALID_RECOGNITION_REQUEST'
  | 'RECOGNITION_IDEMPOTENCY_CONFLICT'
  | 'RECOGNITION_PROVIDER_NOT_CONFIGURED'
  | 'RECOGNITION_OPERATION_NOT_FOUND'
  | 'RECOGNITION_OPERATION_NOT_RECONCILABLE'
  | 'RECOGNITION_COST_MISMATCH'
  | 'RECOGNITION_ADAPTER_RESPONSE_INVALID';

export class RecognitionError extends Error {
  constructor(
    readonly code: RecognitionErrorCode,
    readonly field?: string,
  ) {
    super(field ? `${code}: ${field}` : code);
    this.name = 'RecognitionError';
  }
}

export class RecognitionIdempotencyConflictError extends RecognitionError {
  constructor(readonly operationId: string) {
    super('RECOGNITION_IDEMPOTENCY_CONFLICT', 'idempotencyKey');
    this.name = 'RecognitionIdempotencyConflictError';
  }
}

export class RecognitionAdapterError extends Error {
  constructor(
    readonly code: string,
    readonly providerRequestId?: string,
    readonly delivery: RecognitionDispatchDelivery = 'uncertain',
  ) {
    super(code);
    this.name = 'RecognitionAdapterError';
  }
}
