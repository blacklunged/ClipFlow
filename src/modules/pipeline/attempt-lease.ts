import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import {
  type PipelineClock,
  type PipelineInputRef,
  PipelineStepStateService,
  PipelineStepTransitionError,
  type PipelineStepTransitionResult,
  systemPipelineClock,
} from './step-state.js';

export interface ClaimPipelineStepCommand {
  workerId: string;
  leaseDurationMs: number;
}

export interface CompletePipelineAttemptCommand {
  attemptId: string;
  workerId: string;
  resultRef: PipelineInputRef;
  persist?: (tx: TransactionSql) => Promise<void>;
}

export interface RenewPipelineAttemptLeaseCommand {
  attemptId: string;
  workerId: string;
  leaseDurationMs: number;
}

export interface PipelineAttemptLease {
  stepId: string;
  attemptId: string;
  attemptNo: number;
  workerId: string;
  leaseUntil: Date;
}

export interface PipelineAttemptLeaseServiceOptions {
  clock?: PipelineClock;
  state?: PipelineStepStateService;
}

interface StepClaimRow {
  id: string;
  status: string;
  active_attempt_id: string | null;
  next_attempt_at: Date | null;
}

interface AttemptLeaseRow {
  status: string;
  worker_id: string | null;
  lease_until: Date | null;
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

function leaseDeadline(now: Date, durationMs: number): Date {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0)
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  const leaseUntil = new Date(now.getTime() + durationMs);
  if (!Number.isFinite(leaseUntil.getTime()))
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  return leaseUntil;
}

export class PipelineAttemptLeaseService {
  private readonly clock: PipelineClock;
  private readonly state: PipelineStepStateService;

  constructor(
    private readonly db: Sql,
    options: PipelineAttemptLeaseServiceOptions = {},
  ) {
    this.clock = options.clock ?? systemPipelineClock;
    this.state =
      options.state ?? new PipelineStepStateService(db, undefined, this.clock);
  }

  async claim(
    stepId: string,
    command: ClaimPipelineStepCommand,
    now: Date = readNow(this.clock),
  ): Promise<PipelineAttemptLease | null> {
    const claimedAt = requireNow(now);
    const workerId = requireWorkerId(command.workerId);
    const leaseUntil = leaseDeadline(claimedAt, command.leaseDurationMs);

    return this.db.begin(async (tx) => {
      const steps = await tx<StepClaimRow[]>`
        SELECT id, status, active_attempt_id, next_attempt_at
        FROM pipeline_steps
        WHERE id = ${stepId}
        FOR UPDATE`;
      const step = steps[0];
      if (!step) return null;

      if (step.status === 'running') {
        const attemptId = step.active_attempt_id;
        if (!attemptId) return null;
        const attempts = await tx<{ lease_until: Date | null }[]>`
          SELECT lease_until
          FROM pipeline_attempts
          WHERE id = ${attemptId} AND step_id = ${stepId} AND status = 'running'
          FOR UPDATE`;
        const activeLeaseUntil = attempts[0]?.lease_until;
        if (
          !(activeLeaseUntil instanceof Date) ||
          activeLeaseUntil.getTime() > claimedAt.getTime()
        )
          return null;
        await this.state.transitionInTransaction(
          tx,
          stepId,
          { type: 'expire_lease' },
          claimedAt,
        );
        step.next_attempt_at = null;
      } else if (step.status !== 'queued') {
        return null;
      }

      if (
        step.next_attempt_at !== null &&
        step.next_attempt_at.getTime() > claimedAt.getTime()
      )
        return null;

      const numbers = await tx<{ attempt_no: number }[]>`
        SELECT COALESCE(MAX(attempt_no), 0) + 1 AS attempt_no
        FROM pipeline_attempts
        WHERE step_id = ${stepId}`;
      const attemptNo = numbers[0]?.attempt_no;
      if (!attemptNo)
        throw new PipelineStepTransitionError('INVALID_TRANSITION');

      const attemptId = `attempt-${randomUUID()}`;
      await tx`
        INSERT INTO pipeline_attempts
          (id, step_id, attempt_no, status, worker_id, lease_until)
        VALUES
          (${attemptId}, ${stepId}, ${attemptNo}, 'running', ${workerId},
           ${leaseUntil})`;

      await this.state.transitionInTransaction(
        tx,
        stepId,
        { type: 'start', attemptId },
        claimedAt,
      );

      return {
        stepId,
        attemptId,
        attemptNo,
        workerId,
        leaseUntil,
      };
    });
  }

  async complete(
    stepId: string,
    command: CompletePipelineAttemptCommand,
    now: Date = readNow(this.clock),
  ): Promise<PipelineStepTransitionResult> {
    const completedAt = requireNow(now);
    const workerId = requireWorkerId(command.workerId);

    return this.db.begin(async (tx) => {
      const steps = await tx<
        { status: string; active_attempt_id: string | null }[]
      >`
        SELECT status, active_attempt_id
        FROM pipeline_steps
        WHERE id = ${stepId}
        FOR UPDATE`;
      const step = steps[0];
      if (!step) throw new PipelineStepTransitionError('STEP_NOT_FOUND');
      if (
        step.status !== 'running' ||
        step.active_attempt_id !== command.attemptId
      )
        throw new PipelineStepTransitionError('ATTEMPT_NOT_ACTIVE');

      const attempts = await tx<AttemptLeaseRow[]>`
        SELECT status, worker_id, lease_until
        FROM pipeline_attempts
        WHERE id = ${command.attemptId} AND step_id = ${stepId}
        FOR UPDATE`;
      const attempt = attempts[0];
      if (
        attempt?.status !== 'running' ||
        attempt.worker_id !== workerId ||
        !(attempt.lease_until instanceof Date) ||
        attempt.lease_until.getTime() <= completedAt.getTime()
      )
        throw new PipelineStepTransitionError('ATTEMPT_NOT_ACTIVE');

      await command.persist?.(tx);
      return this.state.transitionInTransaction(
        tx,
        stepId,
        { type: 'succeed', resultRef: command.resultRef },
        completedAt,
      );
    });
  }

  async renew(
    stepId: string,
    command: RenewPipelineAttemptLeaseCommand,
    now: Date = readNow(this.clock),
  ): Promise<PipelineAttemptLease> {
    const renewedAt = requireNow(now);
    const workerId = requireWorkerId(command.workerId);
    const leaseUntil = leaseDeadline(renewedAt, command.leaseDurationMs);

    return this.db.begin(async (tx) => {
      const steps = await tx<
        { status: string; active_attempt_id: string | null }[]
      >`
        SELECT status, active_attempt_id
        FROM pipeline_steps
        WHERE id = ${stepId}
        FOR UPDATE`;
      const step = steps[0];
      if (!step) throw new PipelineStepTransitionError('STEP_NOT_FOUND');
      if (
        step.status !== 'running' ||
        step.active_attempt_id !== command.attemptId
      )
        throw new PipelineStepTransitionError('ATTEMPT_NOT_ACTIVE');

      const attempts = await tx<{ attempt_no: number }[]>`
        UPDATE pipeline_attempts
        SET lease_until = ${leaseUntil},
            heartbeat_at = ${renewedAt},
            updated_at = clock_timestamp()
        WHERE id = ${command.attemptId}
          AND step_id = ${stepId}
          AND status = 'running'
          AND worker_id = ${workerId}
          AND lease_until > ${renewedAt}
        RETURNING attempt_no`;
      const attempt = attempts[0];
      if (!attempt || !Number.isSafeInteger(attempt.attempt_no))
        throw new PipelineStepTransitionError('ATTEMPT_NOT_ACTIVE');

      return {
        stepId,
        attemptId: command.attemptId,
        attemptNo: attempt.attempt_no,
        workerId,
        leaseUntil,
      };
    });
  }
}
