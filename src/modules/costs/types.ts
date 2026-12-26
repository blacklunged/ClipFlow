export type CostKind = 'estimate' | 'reserve' | 'actual';

export type CostStatus = 'recorded' | 'active' | 'settled' | 'released';

export type CostJsonObject = { readonly [key: string]: unknown };

export interface CostRelease {
  readonly actorId: string;
  readonly reason: string;
  readonly fingerprint: string;
  readonly evidence: CostJsonObject;
  readonly metadata: CostJsonObject;
}

export interface CostEntry {
  readonly id: string;
  readonly operationId: string;
  readonly kind: CostKind;
  readonly status: CostStatus;
  readonly workId: string | null;
  readonly pipelineAttemptId: string | null;
  readonly actorId: string;
  readonly currency: string;
  readonly amountMicros: bigint;
  readonly requestFingerprint: string;
  readonly evidence: CostJsonObject;
  readonly metadata: CostJsonObject;
  readonly reserveId: string | null;
  readonly closedAt: string | null;
  readonly release: CostRelease | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RecordCostInput {
  readonly operationId: string;
  readonly actorId: string;
  readonly currency: string;
  readonly amountMicros: bigint;
  readonly workId?: string | null;
  readonly pipelineAttemptId?: string | null;
  readonly evidence?: CostJsonObject;
  readonly metadata?: CostJsonObject;
}

export interface ReleaseCostInput {
  readonly operationId: string;
  readonly actorId: string;
  readonly reason: string;
  readonly evidence?: CostJsonObject;
  readonly metadata?: CostJsonObject;
}

export interface NewCostEntry {
  readonly id: string;
  readonly operationId: string;
  readonly kind: CostKind;
  readonly workId: string | null;
  readonly pipelineAttemptId: string | null;
  readonly actorId: string;
  readonly currency: string;
  readonly amountMicros: bigint;
  readonly requestFingerprint: string;
  readonly evidence: CostJsonObject;
  readonly metadata: CostJsonObject;
}

export interface SettleReserveRecord {
  readonly reserveOperationId: string;
  readonly actual: NewCostEntry;
}

export interface ReleaseReserveRecord {
  readonly operationId: string;
  readonly actorId: string;
  readonly reason: string;
  readonly evidence: CostJsonObject;
  readonly metadata: CostJsonObject;
  readonly releaseFingerprint: string;
}

export interface CostRecordResult {
  readonly entry: CostEntry;
  readonly reused: boolean;
}

export interface CostSettlementResult {
  readonly entry: CostEntry;
  readonly reserve: CostEntry;
  readonly reused: boolean;
}

export interface CostReleaseResult {
  readonly reserve: CostEntry;
  readonly reused: boolean;
}

export interface CostListFilter {
  readonly operationId?: string;
  readonly kind?: CostKind;
  readonly currency?: string;
  readonly workId?: string;
  readonly pipelineAttemptId?: string;
}

export interface CostUsage {
  readonly currency: string;
  readonly estimateMicros: bigint;
  readonly activeReserveMicros: bigint;
  readonly actualMicros: bigint;
}

export interface CostRepository {
  record(entry: NewCostEntry): Promise<CostRecordResult>;
  settleReserve(input: SettleReserveRecord): Promise<CostSettlementResult>;
  releaseReserve(input: ReleaseReserveRecord): Promise<CostReleaseResult>;
  findById(id: string): Promise<CostEntry | undefined>;
  findByOperation(
    operationId: string,
    kind: CostKind,
  ): Promise<CostEntry | undefined>;
  list(filter?: CostListFilter): Promise<CostEntry[]>;
  getUsage(currency: string): Promise<CostUsage>;
  withCurrencyLock<T>(
    currency: string,
    work: (repository: CostRepository) => Promise<T>,
  ): Promise<T>;
}

export type CostErrorCode =
  | 'COST_INVALID_INPUT'
  | 'COST_IDEMPOTENCY_CONFLICT'
  | 'COST_RESERVE_NOT_FOUND'
  | 'COST_RESERVE_STATE_CONFLICT'
  | 'COST_CURRENCY_MISMATCH';

export class CostError extends Error {
  constructor(
    readonly code: CostErrorCode,
    readonly field?: string,
  ) {
    super(field ? `${code}: ${field}` : code);
    this.name = 'CostError';
  }
}

export class CostValidationError extends CostError {
  constructor(field: string) {
    super('COST_INVALID_INPUT', field);
    this.name = 'CostValidationError';
  }
}

export class CostIdempotencyConflictError extends CostError {
  constructor(
    readonly operationId: string,
    readonly kind: CostKind | 'release',
  ) {
    super('COST_IDEMPOTENCY_CONFLICT', `${kind}:${operationId}`);
    this.name = 'CostIdempotencyConflictError';
  }
}

export class CostReserveNotFoundError extends CostError {
  constructor(readonly operationId: string) {
    super('COST_RESERVE_NOT_FOUND', operationId);
    this.name = 'CostReserveNotFoundError';
  }
}

export class CostReserveStateConflictError extends CostError {
  constructor(
    readonly operationId: string,
    readonly status: CostStatus,
  ) {
    super('COST_RESERVE_STATE_CONFLICT', `${operationId}:${status}`);
    this.name = 'CostReserveStateConflictError';
  }
}

export class CostCurrencyMismatchError extends CostError {
  constructor(
    readonly operationId: string,
    readonly reserveCurrency: string,
    readonly actualCurrency: string,
  ) {
    super(
      'COST_CURRENCY_MISMATCH',
      `${operationId}:${reserveCurrency}:${actualCurrency}`,
    );
    this.name = 'CostCurrencyMismatchError';
  }
}
