import type { Sql, TransactionSql } from 'postgres';
import { PipelineAttemptLeaseService } from './attempt-lease.js';
import {
  type PipelineFailureReport,
  type PipelineRetryPolicyResolver,
  PipelineRetryService,
} from './step-retry.js';
import {
  type PipelineClock,
  type PipelineInputRef,
  PipelineStepStateService,
  PipelineStepTransitionError,
  systemPipelineClock,
} from './step-state.js';

export interface PipelineStepExecutionContext {
  stepId: string;
  attemptId: string;
  attemptNo: number;
  workerId: string;
  signal: AbortSignal;
}

export interface PipelineStepOutput {
  resultRef: PipelineInputRef;
  persist: (tx: TransactionSql) => Promise<void>;
}

export type PipelineStepHandler = (
  context: PipelineStepExecutionContext,
) => Promise<PipelineInputRef | PipelineStepOutput>;

export class PipelineExecutionError extends Error {
  readonly failure: PipelineFailureReport;

  constructor(failure: PipelineFailureReport, message: string = failure.code) {
    super(message);
    this.name = 'PipelineExecutionError';
    this.failure = failure;
  }
}

export type PipelineWorkerWait = (
  milliseconds: number,
  signal?: AbortSignal,
) => Promise<void>;

export interface PipelineWorkerRunnerOptions {
  workerId: string;
  handlers: Readonly<Record<string, PipelineStepHandler>>;
  leaseDurationMs: number;
  heartbeatIntervalMs: number;
  retryPolicy: PipelineRetryPolicyResolver;
  pollIntervalMs: number;
  clock?: PipelineClock;
  wait?: PipelineWorkerWait;
}

export type PipelineWorkerRunOutcome =
  | 'succeeded'
  | 'retried'
  | 'failed'
  | 'manual_reconciliation'
  | 'lost'
  | 'interrupted'
  | 'idle';

export type PipelineWorkerRunOnceResult =
  | {
      processed: false;
      stepId: null;
      attemptId: null;
      outcome: 'idle' | 'interrupted';
    }
  | {
      processed: true;
      stepId: string;
      attemptId: string;
      outcome: Exclude<PipelineWorkerRunOutcome, 'idle'>;
    };

interface WorkerStepRow {
  id: string;
  operation: string;
}

function requirePositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`${name} must be a positive integer`);
}

function readNow(clock: PipelineClock, now?: Date): Date {
  const value = now ?? clock.now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  return value;
}

function isAttemptNotActive(error: unknown): boolean {
  return (
    error instanceof PipelineStepTransitionError &&
    error.code === 'ATTEMPT_NOT_ACTIVE'
  );
}

function waitForDelay(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function idleResult(): PipelineWorkerRunOnceResult {
  return {
    processed: false,
    stepId: null,
    attemptId: null,
    outcome: 'idle',
  };
}

function unprocessedInterruption(): PipelineWorkerRunOnceResult {
  return {
    processed: false,
    stepId: null,
    attemptId: null,
    outcome: 'interrupted',
  };
}

export class PipelineWorkerRunner {
  private readonly clock: PipelineClock;
  private readonly handlers: ReadonlyMap<string, PipelineStepHandler>;
  private readonly leases: PipelineAttemptLeaseService;
  private readonly retries: PipelineRetryService;
  private readonly wait: PipelineWorkerWait;

  constructor(
    private readonly db: Sql,
    private readonly options: PipelineWorkerRunnerOptions,
  ) {
    if (options.workerId.trim().length === 0)
      throw new RangeError('workerId must not be empty');
    requirePositiveInteger(options.leaseDurationMs, 'leaseDurationMs');
    requirePositiveInteger(options.heartbeatIntervalMs, 'heartbeatIntervalMs');
    if (options.heartbeatIntervalMs >= options.leaseDurationMs)
      throw new RangeError(
        'heartbeatIntervalMs must be shorter than leaseDurationMs',
      );
    requirePositiveInteger(options.pollIntervalMs, 'pollIntervalMs');

    const handlers = new Map<string, PipelineStepHandler>();
    for (const [operation, handler] of Object.entries(options.handlers)) {
      if (operation.trim().length === 0)
        throw new RangeError('handler operation must not be empty');
      if (typeof handler !== 'function')
        throw new TypeError(`handler for ${operation} must be a function`);
      handlers.set(operation, handler);
    }
    this.handlers = handlers;
    this.clock = options.clock ?? systemPipelineClock;
    this.wait = options.wait ?? waitForDelay;

    const state = new PipelineStepStateService(db, undefined, this.clock);
    this.leases = new PipelineAttemptLeaseService(db, {
      clock: this.clock,
      state,
    });
    this.retries = new PipelineRetryService(db, {
      clock: this.clock,
      state,
      resolvePolicy: options.retryPolicy,
    });
  }

  async runOnce(
    now?: Date,
    signal?: AbortSignal,
  ): Promise<PipelineWorkerRunOnceResult> {
    if (signal?.aborted) return unprocessedInterruption();
    const operations = [...this.handlers.keys()];
    if (operations.length === 0) return idleResult();

    const at = readNow(this.clock, now);
    const candidates = await this.db<WorkerStepRow[]>`
      SELECT s.id, r.operation
      FROM pipeline_steps s
      JOIN pipeline_runs r ON r.id = s.run_id
      LEFT JOIN pipeline_attempts a
        ON a.id = s.active_attempt_id AND a.step_id = s.id
      WHERE r.operation = ANY(${operations}::text[])
        AND (
          (
            s.status = 'queued'
            AND (s.next_attempt_at IS NULL OR s.next_attempt_at <= ${at})
          )
          OR (
            s.status = 'running'
            AND a.status = 'running'
            AND a.lease_until <= ${at}
          )
        )
      ORDER BY
        CASE
          WHEN s.status = 'running' THEN a.lease_until
          ELSE COALESCE(s.next_attempt_at, s.created_at)
        END,
        s.created_at,
        s.id
      LIMIT 1`;
    const candidate = candidates[0];
    if (!candidate) return idleResult();

    const handler = this.handlers.get(candidate.operation);
    if (!handler) return idleResult();

    const lease = await this.leases.claim(
      candidate.id,
      {
        workerId: this.options.workerId,
        leaseDurationMs: this.options.leaseDurationMs,
      },
      at,
    );
    if (!lease) return idleResult();

    return this.execute(
      lease.stepId,
      lease.attemptId,
      lease.attemptNo,
      handler,
      signal,
    );
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const result = await this.runOnce(undefined, signal);
      if (signal.aborted) return;
      if (result.outcome !== 'idle') continue;

      try {
        await this.wait(this.options.pollIntervalMs, signal);
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
    }
  }

  private async execute(
    stepId: string,
    attemptId: string,
    attemptNo: number,
    handler: PipelineStepHandler,
    externalSignal?: AbortSignal,
  ): Promise<PipelineWorkerRunOnceResult> {
    const handlerAbort = new AbortController();
    const heartbeatStop = new AbortController();
    let leaseLost = false;
    let externallyInterrupted = false;

    const onExternalAbort = () => {
      externallyInterrupted = true;
      heartbeatStop.abort();
      handlerAbort.abort(externalSignal?.reason);
    };
    if (externalSignal?.aborted) onExternalAbort();
    else
      externalSignal?.addEventListener('abort', onExternalAbort, {
        once: true,
      });

    const heartbeat = (async () => {
      while (!heartbeatStop.signal.aborted) {
        await waitForDelay(
          this.options.heartbeatIntervalMs,
          heartbeatStop.signal,
        );
        if (heartbeatStop.signal.aborted) return;
        try {
          await this.leases.renew(stepId, {
            attemptId,
            workerId: this.options.workerId,
            leaseDurationMs: this.options.leaseDurationMs,
          });
        } catch (error) {
          leaseLost = true;
          handlerAbort.abort(error);
          return;
        }
      }
    })();

    let output: PipelineInputRef | PipelineStepOutput | undefined;
    let handlerError: unknown;
    let handlerThrew = false;
    try {
      if (!externallyInterrupted)
        output = await handler({
          stepId,
          attemptId,
          attemptNo,
          workerId: this.options.workerId,
          signal: handlerAbort.signal,
        });
    } catch (error) {
      handlerError = error;
      handlerThrew = true;
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      heartbeatStop.abort();
      await heartbeat;
    }

    if (leaseLost) return this.lost(stepId, attemptId);
    if (handlerThrew && isAttemptNotActive(handlerError))
      return this.lost(stepId, attemptId);
    if (externallyInterrupted)
      return this.reportFailure(
        stepId,
        attemptId,
        { category: 'transient', code: 'WORKER_INTERRUPTED' },
        'interrupted',
      );
    if (handlerThrew)
      return this.reportFailure(
        stepId,
        attemptId,
        handlerError instanceof PipelineExecutionError
          ? handlerError.failure
          : { category: 'transient', code: 'WORKER_FAILURE' },
      );

    try {
      if (!output) throw new Error('MISSING_PIPELINE_RESULT');
      await this.leases.complete(stepId, {
        attemptId,
        workerId: this.options.workerId,
        ...('resultRef' in output ? output : { resultRef: output }),
      });
      return {
        processed: true,
        stepId,
        attemptId,
        outcome: 'succeeded',
      };
    } catch (error) {
      if (isAttemptNotActive(error)) return this.lost(stepId, attemptId);
      throw error;
    }
  }

  private async reportFailure(
    stepId: string,
    attemptId: string,
    failure: PipelineFailureReport,
    forcedOutcome?: 'interrupted',
  ): Promise<PipelineWorkerRunOnceResult> {
    try {
      const resolution = await this.retries.reportFailure(stepId, {
        attemptId,
        workerId: this.options.workerId,
        failure,
      });
      return {
        processed: true,
        stepId,
        attemptId,
        outcome:
          forcedOutcome ??
          (resolution.decision === 'manual_reconciliation'
            ? 'manual_reconciliation'
            : resolution.decision === 'retry'
              ? 'retried'
              : 'failed'),
      };
    } catch (error) {
      if (isAttemptNotActive(error)) return this.lost(stepId, attemptId);
      throw error;
    }
  }

  private lost(stepId: string, attemptId: string): PipelineWorkerRunOnceResult {
    return {
      processed: true,
      stepId,
      attemptId,
      outcome: 'lost',
    };
  }
}
