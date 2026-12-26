import type { Sql } from 'postgres';
import {
  RecognitionError,
  RecognitionIdempotencyConflictError,
  type CompleteRecognitionDispatchInput,
  type CompleteRecognitionReconciliationInput,
  type PreparedRecognitionOperation,
  type RecognitionOperationRecord,
  type RecognitionOperationRepository,
  type RecognitionOperationState,
  type RecognitionReconciliationStatus,
  type RecognitionRequestSnapshot,
  type RecognitionResultRef,
} from '../../modules/transcription/recognition-types.js';

type RecognitionOperationRow = {
  id: string;
  actorId: string;
  workId: string | null;
  pipelineStepId: string | null;
  pipelineAttemptId: string | null;
  requestKey: string;
  requestFingerprint: string;
  budgetId: string;
  requestPayload: unknown;
  state: RecognitionOperationState;
  reconciliationStatus: RecognitionReconciliationStatus;
  providerRequestId: string | null;
  actualMicros: string | number | bigint | null;
  resultRef: RecognitionResultRef | null;
  errorCode: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  dispatchedAt: Date | string | null;
  reconciledAt: Date | string | null;
};

const operationColumns = (sql: Sql) => sql`
  id,
  actor_id as "actorId",
  work_id as "workId",
  pipeline_step_id as "pipelineStepId",
  pipeline_attempt_id as "pipelineAttemptId",
  request_key as "requestKey",
  request_fingerprint as "requestFingerprint",
  budget_id as "budgetId",
  request_payload as "requestPayload",
  state,
  reconciliation_status as "reconciliationStatus",
  provider_request_id as "providerRequestId",
  actual_micros as "actualMicros",
  result_ref as "resultRef",
  error_code as "errorCode",
  created_at as "createdAt",
  updated_at as "updatedAt",
  dispatched_at as "dispatchedAt",
  reconciled_at as "reconciledAt"
`;

function isoDate(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function exactBigint(value: string | number | bigint): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && /^-?[0-9]+$/.test(value))
    return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value))
    return BigInt(value);
  throw new RangeError('stored bigint value is not exact');
}

function serializedRequest(request: RecognitionRequestSnapshot) {
  return {
    identity: request.identity,
    intervals: request.intervals,
    estimate: {
      currency: request.estimate.currency,
      amountMicros: request.estimate.amountMicros.toString(),
    },
  };
}

function parseStoredRequest(value: unknown): RecognitionRequestSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('stored recognition request is not an object');
  const request = value as {
    identity?: RecognitionRequestSnapshot['identity'];
    intervals?: RecognitionRequestSnapshot['intervals'];
    estimate?: { currency?: string; amountMicros?: string };
  };
  if (
    !request.identity ||
    !request.intervals ||
    !request.estimate ||
    typeof request.estimate.currency !== 'string' ||
    typeof request.estimate.amountMicros !== 'string' ||
    !/^[0-9]+$/.test(request.estimate.amountMicros)
  )
    throw new Error('stored recognition request is invalid');
  return {
    identity: request.identity,
    intervals: request.intervals,
    estimate: {
      currency: request.estimate.currency,
      amountMicros: BigInt(request.estimate.amountMicros),
    },
  };
}

function toRecord(row: RecognitionOperationRow): RecognitionOperationRecord {
  return {
    id: row.id,
    actorId: row.actorId,
    workId: row.workId,
    pipelineStepId: row.pipelineStepId,
    pipelineAttemptId: row.pipelineAttemptId,
    requestKey: row.requestKey,
    requestFingerprint: row.requestFingerprint,
    budgetId: row.budgetId,
    request: parseStoredRequest(row.requestPayload),
    state: row.state,
    reconciliationStatus: row.reconciliationStatus,
    providerRequestId: row.providerRequestId,
    actualMicros:
      row.actualMicros === null ? null : exactBigint(row.actualMicros),
    resultRef: row.resultRef,
    errorCode: row.errorCode,
    createdAt: isoDate(row.createdAt),
    updatedAt: isoDate(row.updatedAt),
    dispatchedAt: row.dispatchedAt === null ? null : isoDate(row.dispatchedAt),
    reconciledAt: row.reconciledAt === null ? null : isoDate(row.reconciledAt),
  };
}

export class SqlRecognitionOperationRepository
  implements RecognitionOperationRepository
{
  constructor(private readonly sql: Sql) {}

  async createPrepared(
    operation: PreparedRecognitionOperation,
  ): Promise<{ operation: RecognitionOperationRecord; created: boolean }> {
    const inserted = await this.sql<RecognitionOperationRow[]>`
      insert into recognition_operations
        (id, actor_id, work_id, pipeline_step_id, pipeline_attempt_id,
         request_key, request_fingerprint, budget_id, request_payload,
         currency, estimated_micros, state, reconciliation_status)
      values
        (${operation.id}, ${operation.actorId}, ${operation.workId},
         ${operation.pipelineStepId}, ${operation.pipelineAttemptId},
         ${operation.requestKey}, ${operation.requestFingerprint},
         ${operation.budgetId},
         ${this.sql.json(serializedRequest(operation.request))},
         ${operation.request.estimate.currency},
         ${operation.request.estimate.amountMicros},
         'prepared', 'not_required')
      on conflict (actor_id, request_key) do nothing
      returning ${operationColumns(this.sql)}
    `;
    if (inserted[0]) return { operation: toRecord(inserted[0]), created: true };

    const existing = await this.findByRequest(
      operation.actorId,
      operation.requestKey,
    );
    if (!existing)
      throw new RecognitionError('RECOGNITION_OPERATION_NOT_FOUND');
    if (existing.requestFingerprint !== operation.requestFingerprint)
      throw new RecognitionIdempotencyConflictError(existing.id);
    return { operation: existing, created: false };
  }

  async findByRequest(
    actorId: string,
    requestKey: string,
  ): Promise<RecognitionOperationRecord | undefined> {
    const rows = await this.sql<RecognitionOperationRow[]>`
      select ${operationColumns(this.sql)}
      from recognition_operations
      where actor_id = ${actorId} and request_key = ${requestKey}
      limit 1
    `;
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async get(
    operationId: string,
  ): Promise<RecognitionOperationRecord | undefined> {
    const rows = await this.sql<RecognitionOperationRow[]>`
      select ${operationColumns(this.sql)}
      from recognition_operations
      where id = ${operationId}
      limit 1
    `;
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async claimDispatch(
    operationId: string,
  ): Promise<RecognitionOperationRecord | undefined> {
    const rows = await this.sql<RecognitionOperationRow[]>`
      update recognition_operations
      set state = 'dispatched',
          dispatched_at = coalesce(dispatched_at, now()),
          updated_at = now()
      where id = ${operationId} and state = 'prepared'
      returning ${operationColumns(this.sql)}
    `;
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async recoverStaleDispatch(
    operationId: string,
    staleBefore: Date,
  ): Promise<RecognitionOperationRecord | undefined> {
    const rows = await this.sql<RecognitionOperationRow[]>`
      update recognition_operations
      set state = 'uncertain',
          reconciliation_status = 'pending',
          error_code = coalesce(error_code, 'DISPATCH_LEASE_EXPIRED'),
          updated_at = now()
      where id = ${operationId}
        and state = 'dispatched'
        and dispatched_at is not null
        and dispatched_at <= ${staleBefore}
      returning ${operationColumns(this.sql)}
    `;
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async completeDispatch(
    input: CompleteRecognitionDispatchInput,
  ): Promise<RecognitionOperationRecord | undefined> {
    const resultRef =
      input.resultRef === null ? null : this.sql.json(input.resultRef);
    const notCharged = input.state === 'not_charged';
    const rows = await this.sql<RecognitionOperationRow[]>`
      update recognition_operations
      set state = ${input.state},
          reconciliation_status = ${notCharged ? 'no_charge' : 'pending'},
          provider_request_id = coalesce(
            ${input.providerRequestId}, provider_request_id
          ),
          result_ref = coalesce(${resultRef}::jsonb, result_ref),
          error_code = ${input.errorCode},
          reconciled_at = case
            when ${notCharged} and reconciled_at is null then now()
            else reconciled_at
          end,
          updated_at = now()
      where id = ${input.operationId} and state = 'dispatched'
      returning ${operationColumns(this.sql)}
    `;
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async completeReconciliation(
    input: CompleteRecognitionReconciliationInput,
  ): Promise<RecognitionOperationRecord | undefined> {
    const rows = await this.sql<RecognitionOperationRow[]>`
      update recognition_operations
      set state = ${input.state},
          reconciliation_status = ${input.reconciliationStatus},
          provider_request_id = coalesce(
            ${input.providerRequestId}, provider_request_id
          ),
          actual_micros = ${input.actualMicros},
          error_code = ${input.errorCode},
          reconciled_at = case
            when ${input.reconciliationStatus} = 'pending' then reconciled_at
            else now()
          end,
          updated_at = now()
      where id = ${input.operationId}
        and state in ('uncertain', 'succeeded')
        and reconciliation_status in ('not_required', 'pending')
      returning ${operationColumns(this.sql)}
    `;
    return rows[0] ? toRecord(rows[0]) : undefined;
  }
}
