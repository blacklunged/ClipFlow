import type { Sql } from 'postgres';
import {
  type PipelineClock,
  PipelineStepStateService,
  PipelineStepTransitionError,
  type PipelineStepView,
  systemPipelineClock,
} from './step-state.js';

export type PipelineFailureCategory =
  'transient' | 'validation' | 'permanent' | 'unknown_charge';

export type PipelineFailureReport =
  | {
      category: 'transient';
      code: string;
      retryAfterMs?: number;
    }
  | { category: 'validation'; code: string }
  | { category: 'permanent'; code: string }
  | { category: 'unknown_charge'; code: string };

export type PipelineRetryBackoff =
  | { kind: 'fixed'; delayMs: number }
  | { kind: 'exponential'; initialDelayMs: number; multiplier?: number };

export interface PipelineRetryPolicy {
  maxAttempts: number;
  maxDelayMs: number;
  backoff: PipelineRetryBackoff;
}

export interface PipelineOperationIdentity {
  operation: string;
  stage: string;
}

export type PipelineRetryPolicyResolver = (
  step: PipelineOperationIdentity,
) => PipelineRetryPolicy;

export interface ReportPipelineFailureCommand {
  attemptId: string;
  workerId: string;
  failure: PipelineFailureReport;
}

export interface PipelineFailureResolution {
  decision: 'retry' | 'fail' | 'manual_reconciliation';
  category: PipelineFailureCategory;
  step: PipelineStepView;
  failureCode: string;
  attemptNo: number;
  delayMs: number | null;
  nextAttemptAt: Date | null;
}

export interface PipelineRetryServiceOptions {
  resolvePolicy: PipelineRetryPolicyResolver;
  clock?: PipelineClock;
  state?: PipelineStepStateService;
}

interface RetryStepRow {
  id: string;
  status: string;
  active_attempt_id: string | null;
  stage: string;
  operation: string;
}

interface RetryAttemptRow {
  status: string;
  worker_id: string | null;
  lease_until: Date | null;
  attempt_no: number;
}

function readNow(clock: PipelineClock): Date {
  const now = clock.now();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  return now;
}

function requireNow(now: Date): Date {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  return now;
}

function requireWorkerId(workerId: string): string {
  if (workerId.length === 0)
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  return workerId;
}

function requireFailureCode(code: string): string {
  const normalized = code.trim();
  if (normalized.length === 0)
    throw new PipelineStepTransitionError('INVALID_FAILURE_CODE');
  return normalized;
}

function validateRetryPolicy(policy: PipelineRetryPolicy): void {
  if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1)
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  if (!Number.isSafeInteger(policy.maxDelayMs) || policy.maxDelayMs < 0)
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  if (policy.backoff.kind === 'fixed') {
    if (
      !Number.isSafeInteger(policy.backoff.delayMs) ||
      policy.backoff.delayMs < 0
    )
      throw new PipelineStepTransitionError('INVALID_TRANSITION');
    return;
  }
  if (policy.backoff.kind === 'exponential') {
    if (
      !Number.isSafeInteger(policy.backoff.initialDelayMs) ||
      policy.backoff.initialDelayMs < 0
    )
      throw new PipelineStepTransitionError('INVALID_TRANSITION');
    const multiplier = policy.backoff.multiplier ?? 2;
    if (!Number.isFinite(multiplier) || multiplier < 1)
      throw new PipelineStepTransitionError('INVALID_TRANSITION');
    return;
  }
  throw new PipelineStepTransitionError('INVALID_TRANSITION');
}

function calculateRetryDelay(
  policy: PipelineRetryPolicy,
  attemptNo: number,
  retryAfterMs: number,
): number {
  const backoffDelay =
    policy.backoff.kind === 'fixed'
      ? policy.backoff.delayMs
      : policy.backoff.initialDelayMs *
        (policy.backoff.multiplier ?? 2) ** (attemptNo - 1);
  return Math.min(Math.max(backoffDelay, retryAfterMs), policy.maxDelayMs);
}

export function pipelineRetryPolicyByOperation(
  policies: Readonly<Record<string, PipelineRetryPolicy>>,
  fallback: PipelineRetryPolicy,
): PipelineRetryPolicyResolver {
  return ({ operation }) => {
    const policy = Object.hasOwn(policies, operation)
      ? policies[operation]
      : undefined;
    return policy ?? fallback;
  };
}

export function parseRetryAfterMs(
  value: string | null | undefined,
  now: Date,
): number | null {
  const current = requireNow(now);
  const normalized = value?.trim();
  if (!normalized) return null;
  if (/^-?\d+$/.test(normalized)) {
    const seconds = Number(normalized);
    if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
    const milliseconds = seconds * 1000;
    return Number.isSafeInteger(milliseconds) ? milliseconds : null;
  }
  const timestamp = Date.parse(normalized);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, timestamp - current.getTime());
}

export class PipelineRetryService {
  private readonly clock: PipelineClock;
  private readonly state: PipelineStepStateService;

  constructor(
    private readonly db: Sql,
    private readonly options: PipelineRetryServiceOptions,
  ) {
    this.clock = options.clock ?? systemPipelineClock;
    this.state =
      options.state ?? new PipelineStepStateService(db, undefined, this.clock);
  }

  async reportFailure(
    stepId: string,
    command: ReportPipelineFailureCommand,
    now: Date = readNow(this.clock),
  ): Promise<PipelineFailureResolution> {
    const failedAt = requireNow(now);
    const workerId = requireWorkerId(command.workerId);
    const failureCode = requireFailureCode(command.failure.code);
    const retryAfterMs =
      command.failure.category === 'transient'
        ? (command.failure.retryAfterMs ?? 0)
        : 0;
    if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0)
      throw new PipelineStepTransitionError('INVALID_TRANSITION');

    return this.db.begin(async (tx) => {
      const steps = await tx<RetryStepRow[]>`
        SELECT s.id, s.status, s.active_attempt_id, s.stage, r.operation
        FROM pipeline_steps s
        JOIN pipeline_runs r ON r.id = s.run_id
        WHERE s.id = ${stepId}
        FOR UPDATE OF s`;
      const step = steps[0];
      if (!step) throw new PipelineStepTransitionError('STEP_NOT_FOUND');
      if (
        step.status !== 'running' ||
        step.active_attempt_id !== command.attemptId
      )
        throw new PipelineStepTransitionError('ATTEMPT_NOT_ACTIVE');

      const attempts = await tx<RetryAttemptRow[]>`
        SELECT status, worker_id, lease_until, attempt_no
        FROM pipeline_attempts
        WHERE id = ${command.attemptId} AND step_id = ${stepId}
        FOR UPDATE`;
      const attempt = attempts[0];
      if (
        attempt?.status !== 'running' ||
        attempt.worker_id !== workerId ||
        !(attempt.lease_until instanceof Date) ||
        attempt.lease_until.getTime() <= failedAt.getTime() ||
        !Number.isSafeInteger(attempt.attempt_no) ||
        attempt.attempt_no < 1
      )
        throw new PipelineStepTransitionError('ATTEMPT_NOT_ACTIVE');

      if (
        command.failure.category === 'validation' ||
        command.failure.category === 'permanent'
      ) {
        const result = await this.state.transitionInTransaction(
          tx,
          stepId,
          { type: 'fail', failureCode },
          failedAt,
        );
        return {
          decision: 'fail',
          category: command.failure.category,
          step: result.step,
          failureCode,
          attemptNo: attempt.attempt_no,
          delayMs: null,
          nextAttemptAt: null,
        };
      }

      if (command.failure.category === 'unknown_charge') {
        await this.state.transitionInTransaction(
          tx,
          stepId,
          { type: 'fail', failureCode },
          failedAt,
        );
        const result = await this.state.transitionInTransaction(
          tx,
          stepId,
          { type: 'waiting_manual' },
          failedAt,
        );
        return {
          decision: 'manual_reconciliation',
          category: command.failure.category,
          step: result.step,
          failureCode,
          attemptNo: attempt.attempt_no,
          delayMs: null,
          nextAttemptAt: null,
        };
      }

      const policy = this.options.resolvePolicy({
        operation: step.operation,
        stage: step.stage,
      });
      validateRetryPolicy(policy);
      if (attempt.attempt_no >= policy.maxAttempts) {
        const result = await this.state.transitionInTransaction(
          tx,
          stepId,
          { type: 'fail', failureCode },
          failedAt,
        );
        return {
          decision: 'fail',
          category: command.failure.category,
          step: result.step,
          failureCode,
          attemptNo: attempt.attempt_no,
          delayMs: null,
          nextAttemptAt: null,
        };
      }

      const delayMs = calculateRetryDelay(
        policy,
        attempt.attempt_no,
        retryAfterMs,
      );
      const nextAttemptAt = new Date(failedAt.getTime() + delayMs);
      if (!Number.isFinite(nextAttemptAt.getTime()))
        throw new PipelineStepTransitionError('INVALID_TRANSITION');
      const result = await this.state.transitionInTransaction(
        tx,
        stepId,
        { type: 'retry', failureCode, nextAttemptAt },
        failedAt,
      );
      return {
        decision: 'retry',
        category: command.failure.category,
        step: result.step,
        failureCode,
        attemptNo: attempt.attempt_no,
        delayMs,
        nextAttemptAt,
      };
    });
  }
}
