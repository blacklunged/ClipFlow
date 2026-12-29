import type { ISql, Sql, TransactionSql } from 'postgres';

export const pipelineStepStatuses = [
  'pending',
  'queued',
  'running',
  'waiting_manual',
  'waiting_review',
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
] as const;

export type PipelineStepStatus = (typeof pipelineStepStatuses)[number];

export interface PipelineInputRef {
  id: string;
  revision: number;
}

export interface PipelineStepView {
  id: string;
  runId: string;
  stage: string;
  inputRefs: PipelineInputRef[];
  mode: 'automatic' | 'manual';
  status: PipelineStepStatus;
  activeAttemptId: string | null;
  nextAttemptAt: Date | null;
  acceptedResultRef: PipelineInputRef | null;
}

export interface PipelineStepTransitionResult {
  step: PipelineStepView;
  missingInputRefs: PipelineInputRef[];
}

export type PipelineStepTransition =
  | { type: 'queue' }
  | { type: 'start'; attemptId: string }
  | { type: 'waiting_manual' }
  | { type: 'waiting_review' }
  | { type: 'succeed'; resultRef: PipelineInputRef }
  | { type: 'retry'; failureCode: string; nextAttemptAt: Date }
  | { type: 'expire_lease' }
  | { type: 'fail'; failureCode: string }
  | { type: 'skip' }
  | { type: 'cancel' };

export interface PipelineStagePolicy {
  isOptional(stage: string): boolean;
}

export interface PipelineClock {
  now(): Date;
}

export const systemPipelineClock: PipelineClock = {
  now: () => new Date(),
};

export const EPISODE_SELECTION_STAGE = 'episodeSelection';

export class PipelineStepTransitionError extends Error {
  constructor(
    readonly code:
      | 'STEP_NOT_FOUND'
      | 'INVALID_TRANSITION'
      | 'INVALID_INPUT_REFERENCE'
      | 'REQUIRED_STEP_CANNOT_BE_SKIPPED'
      | 'ATTEMPT_NOT_ACTIVE'
      | 'ATTEMPT_OUTCOME_MISMATCH'
      | 'RESULT_NOT_AVAILABLE'
      | 'RESULT_ALREADY_ACCEPTED'
      | 'INVALID_FAILURE_CODE',
  ) {
    super(code);
  }
}

interface StepRow {
  id: string;
  run_id: string;
  stage: string;
  input_refs: unknown;
  mode: string;
  status: string;
  active_attempt_id: string | null;
  next_attempt_at: Date | null;
  accepted_result_ref: unknown;
  work_id: string;
}

const transitions: Record<PipelineStepStatus, readonly PipelineStepStatus[]> = {
  pending: [
    'queued',
    'waiting_manual',
    'waiting_review',
    'skipped',
    'cancelled',
  ],
  queued: ['running', 'waiting_manual', 'cancelled'],
  running: [
    'succeeded',
    'queued',
    'failed',
    'waiting_manual',
    'waiting_review',
    'cancelled',
  ],
  waiting_manual: ['succeeded', 'queued', 'cancelled'],
  waiting_review: ['succeeded', 'cancelled'],
  failed: ['queued', 'waiting_manual', 'cancelled'],
  succeeded: [],
  skipped: [],
  cancelled: [],
};

const failClosedStagePolicy: PipelineStagePolicy = {
  isOptional: () => false,
};

function isStepStatus(value: string): value is PipelineStepStatus {
  return pipelineStepStatuses.includes(value as PipelineStepStatus);
}

function parseInputRef(value: unknown): PipelineInputRef {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new PipelineStepTransitionError('INVALID_INPUT_REFERENCE');
  const ref = value as Record<string, unknown>;
  if (
    typeof ref.id === 'string' &&
    ref.id.length > 0 &&
    Number.isSafeInteger(ref.revision) &&
    (ref.revision as number) > 0
  )
    return { id: ref.id, revision: ref.revision as number };
  throw new PipelineStepTransitionError('INVALID_INPUT_REFERENCE');
}

function parseInputRefs(value: unknown): PipelineInputRef[] {
  if (!Array.isArray(value))
    throw new PipelineStepTransitionError('INVALID_INPUT_REFERENCE');
  return value.map(parseInputRef);
}

function parseAcceptedResultRef(value: unknown): PipelineInputRef | null {
  return value === null ? null : parseInputRef(value);
}

function toView(row: StepRow): PipelineStepView {
  if (!isStepStatus(row.status))
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  if (row.mode !== 'automatic' && row.mode !== 'manual')
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  return {
    id: row.id,
    runId: row.run_id,
    stage: row.stage,
    inputRefs: parseInputRefs(row.input_refs),
    mode: row.mode,
    status: row.status,
    activeAttemptId: row.active_attempt_id,
    nextAttemptAt: row.next_attempt_at,
    acceptedResultRef: parseAcceptedResultRef(row.accepted_result_ref),
  };
}

function nextStatus(
  current: PipelineStepStatus,
  transition: PipelineStepTransition,
): PipelineStepStatus {
  const target: PipelineStepStatus =
    transition.type === 'queue' ||
    transition.type === 'retry' ||
    transition.type === 'expire_lease'
      ? 'queued'
      : transition.type === 'start'
        ? 'running'
        : transition.type === 'succeed'
          ? 'succeeded'
          : transition.type === 'fail'
            ? 'failed'
            : transition.type === 'skip'
              ? 'skipped'
              : transition.type === 'cancel'
                ? 'cancelled'
                : transition.type;
  if (!transitions[current].includes(target))
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  if (
    (transition.type === 'retry' || transition.type === 'expire_lease') &&
    current !== 'running'
  )
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  return target;
}

function requireClockValue(clock: PipelineClock): Date {
  const now = clock.now();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
    throw new PipelineStepTransitionError('INVALID_TRANSITION');
  return now;
}

export class PipelineStepStateService {
  constructor(
    private readonly db: Sql,
    private readonly stagePolicy: PipelineStagePolicy = failClosedStagePolicy,
    private readonly clock: PipelineClock = systemPipelineClock,
  ) {}

  async get(stepId: string): Promise<PipelineStepView | null> {
    const rows = await this.db<StepRow[]>`
      SELECT s.id, s.run_id, s.stage, s.input_refs, s.mode, s.status,
             s.active_attempt_id, s.next_attempt_at, s.accepted_result_ref,
             r.work_id
      FROM pipeline_steps s
      JOIN pipeline_runs r ON r.id = s.run_id
      WHERE s.id = ${stepId}`;
    return rows[0] ? toView(rows[0]) : null;
  }

  async transition(
    stepId: string,
    command: PipelineStepTransition,
  ): Promise<PipelineStepTransitionResult> {
    return this.db.begin((tx) =>
      this.transitionInTransaction(tx, stepId, command),
    );
  }

  async provideManualResult(
    stepId: string,
    resultRef: PipelineInputRef,
    now: Date = requireClockValue(this.clock),
  ): Promise<PipelineStepTransitionResult> {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
      throw new PipelineStepTransitionError('INVALID_TRANSITION');
    const normalizedResultRef = parseInputRef(resultRef);

    return this.db.begin(async (tx) => {
      const row = await this.readStepForUpdate(tx, stepId);
      if (!row) throw new PipelineStepTransitionError('STEP_NOT_FOUND');
      const current = toView(row);

      if (current.status === 'succeeded') {
        if (
          current.acceptedResultRef?.id === normalizedResultRef.id &&
          current.acceptedResultRef.revision === normalizedResultRef.revision
        )
          return { step: current, missingInputRefs: [] };
        throw new PipelineStepTransitionError('RESULT_ALREADY_ACCEPTED');
      }
      if (current.status === 'cancelled' || current.status === 'skipped')
        throw new PipelineStepTransitionError('INVALID_TRANSITION');

      if (
        current.status !== 'waiting_manual' &&
        current.status !== 'waiting_review'
      )
        await this.transitionInTransaction(
          tx,
          stepId,
          { type: 'waiting_manual' },
          now,
        );

      return this.transitionInTransaction(
        tx,
        stepId,
        { type: 'succeed', resultRef: normalizedResultRef },
        now,
      );
    });
  }

  async cancel(
    stepId: string,
    now: Date = requireClockValue(this.clock),
  ): Promise<PipelineStepTransitionResult> {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
      throw new PipelineStepTransitionError('INVALID_TRANSITION');

    return this.db.begin(async (tx) => {
      const row = await this.readStepForUpdate(tx, stepId);
      if (!row) throw new PipelineStepTransitionError('STEP_NOT_FOUND');
      const current = toView(row);
      if (current.status === 'cancelled')
        return { step: current, missingInputRefs: [] };
      if (current.status === 'succeeded' || current.status === 'skipped')
        throw new PipelineStepTransitionError('INVALID_TRANSITION');
      return this.transitionInTransaction(tx, stepId, { type: 'cancel' }, now);
    });
  }

  async transitionInTransaction(
    tx: TransactionSql,
    stepId: string,
    command: PipelineStepTransition,
    now: Date = requireClockValue(this.clock),
  ): Promise<PipelineStepTransitionResult> {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
      throw new PipelineStepTransitionError('INVALID_TRANSITION');
    const row = await this.readStepForUpdate(tx, stepId);
    if (!row) throw new PipelineStepTransitionError('STEP_NOT_FOUND');
    const current = toView(row);
    const target = nextStatus(current.status, command);

    if (command.type === 'skip' && !this.stagePolicy.isOptional(row.stage))
      throw new PipelineStepTransitionError('REQUIRED_STEP_CANNOT_BE_SKIPPED');

    let missingInputRefs: PipelineInputRef[] = [];
    if (command.type === 'queue') {
      missingInputRefs = await this.findMissingInputs(
        tx,
        row.work_id,
        current.inputRefs,
      );
    }

    if (command.type === 'start')
      await this.activateAttempt(tx, row, command.attemptId, now);

    const acceptedResult = parseAcceptedResultRef(row.accepted_result_ref);
    const requestedResult =
      command.type === 'succeed' ? parseInputRef(command.resultRef) : null;
    if (command.type === 'succeed' && requestedResult) {
      if (acceptedResult !== null) {
        if (
          acceptedResult.id !== requestedResult.id ||
          acceptedResult.revision !== requestedResult.revision
        )
          throw new PipelineStepTransitionError('RESULT_ALREADY_ACCEPTED');
      } else {
        const canAccept =
          row.stage === EPISODE_SELECTION_STAGE
            ? await this.episodeSceneExists(tx, row, requestedResult)
            : await this.inputExists(tx, row.work_id, requestedResult);
        if (!canAccept)
          throw new PipelineStepTransitionError('RESULT_NOT_AVAILABLE');
      }
    } else if (
      acceptedResult !== null &&
      command.type !== 'start' &&
      command.type !== 'expire_lease' &&
      command.type !== 'retry'
    )
      throw new PipelineStepTransitionError('RESULT_ALREADY_ACCEPTED');

    if (current.status === 'running' && target !== 'running')
      await this.finishActiveAttempt(tx, row, command, target, now);

    const actualTarget =
      command.type === 'queue' && missingInputRefs.length > 0
        ? 'waiting_manual'
        : target;
    const resultRef = requestedResult
      ? tx.json(requestedResult)
      : acceptedResult !== null &&
          (command.type === 'start' ||
            command.type === 'expire_lease' ||
            command.type === 'retry')
        ? tx.json(acceptedResult)
        : null;
    const nextAttemptAt =
      command.type === 'retry' ? command.nextAttemptAt : null;
    if (
      command.type === 'retry' &&
      !Number.isFinite(command.nextAttemptAt.getTime())
    )
      throw new PipelineStepTransitionError('INVALID_TRANSITION');

    const updated = await tx<StepRow[]>`
        UPDATE pipeline_steps
        SET status = ${actualTarget},
            active_attempt_id = ${command.type === 'start' ? command.attemptId : null},
            next_attempt_at = ${nextAttemptAt},
            accepted_result_ref = ${resultRef},
            updated_at = clock_timestamp()
        WHERE id = ${stepId}
        RETURNING id, run_id, stage, input_refs, mode, status,
                  active_attempt_id, next_attempt_at, accepted_result_ref,
                  ${row.work_id}::text AS work_id`;

    return {
      step: toView(updated[0]),
      missingInputRefs,
    };
  }

  private async readStepForUpdate(
    tx: TransactionSql,
    stepId: string,
  ): Promise<StepRow | undefined> {
    const rows = await tx<StepRow[]>`
        SELECT s.id, s.run_id, s.stage, s.input_refs, s.mode, s.status,
               s.active_attempt_id, s.next_attempt_at,
               s.accepted_result_ref, r.work_id
        FROM pipeline_steps s
        JOIN pipeline_runs r ON r.id = s.run_id
        WHERE s.id = ${stepId}
        FOR UPDATE OF s`;
    return rows[0];
  }

  private async findMissingInputs(
    tx: ISql,
    workId: string,
    refs: PipelineInputRef[],
  ): Promise<PipelineInputRef[]> {
    const missing: PipelineInputRef[] = [];
    for (const ref of refs)
      if (!(await this.inputExists(tx, workId, ref))) missing.push(ref);
    return missing;
  }

  private async episodeSceneExists(
    tx: ISql,
    row: StepRow,
    ref: PipelineInputRef,
  ): Promise<boolean> {
    const scenes = await tx`
      SELECT 1 FROM highlight_revisions
      WHERE highlight_id = ${ref.id} AND revision = ${ref.revision}
        AND work_id = ${row.work_id} AND selection_run_id = ${row.run_id}
        AND origin = 'clipyyy'
      LIMIT 1`;
    return scenes.length > 0;
  }

  private async inputExists(
    tx: ISql,
    workId: string,
    ref: PipelineInputRef,
  ): Promise<boolean> {
    const rows = await tx`
            SELECT 1
            FROM artifacts a
            JOIN work_artifacts wa ON wa.artifact_id = a.id
            WHERE a.id = ${ref.id} AND ${ref.revision} = 1
              AND a.validation_status = 'accepted'
              AND wa.work_id = ${workId}
            LIMIT 1`.then(async (artifacts) => {
      if (artifacts.length > 0) return artifacts;
      return tx`
            SELECT 1 FROM manual_results
            WHERE result_id = ${ref.id} AND revision = ${ref.revision}
              AND work_id = ${workId} AND validation_status = 'accepted'
            LIMIT 1`;
    });
    return rows.length > 0;
  }

  private async activateAttempt(
    tx: ISql,
    step: StepRow,
    attemptId: string,
    now: Date,
  ): Promise<void> {
    const rows = await tx`
      SELECT 1 FROM pipeline_attempts
      WHERE id = ${attemptId} AND step_id = ${step.id} AND status = 'running'
        AND worker_id IS NOT NULL AND lease_until > ${now}
      FOR UPDATE`;
    if (!rows[0]) throw new PipelineStepTransitionError('ATTEMPT_NOT_ACTIVE');
    const dispatchable = await tx`
      SELECT 1 FROM pipeline_steps
      WHERE id = ${step.id} AND status = 'queued'
        AND (next_attempt_at IS NULL OR next_attempt_at <= ${now})
      FOR UPDATE`;
    if (!dispatchable[0])
      throw new PipelineStepTransitionError('INVALID_TRANSITION');
  }

  private async finishActiveAttempt(
    tx: ISql,
    step: StepRow,
    command: PipelineStepTransition,
    target: PipelineStepStatus,
    now: Date,
  ): Promise<void> {
    const attemptId = step.active_attempt_id;
    if (!attemptId) throw new PipelineStepTransitionError('ATTEMPT_NOT_ACTIVE');

    const attemptStatus =
      command.type === 'expire_lease'
        ? 'expired'
        : target === 'succeeded' || target === 'waiting_review'
          ? 'succeeded'
          : target === 'failed' || target === 'queued'
            ? 'failed'
            : 'cancelled';
    if (command.type === 'expire_lease') {
      const active = await tx`
        SELECT lease_until FROM pipeline_attempts
        WHERE id = ${attemptId} AND step_id = ${step.id} AND status = 'running'
        FOR UPDATE`;
      if (!active[0])
        throw new PipelineStepTransitionError('ATTEMPT_NOT_ACTIVE');
      if (
        !(active[0].lease_until instanceof Date) ||
        active[0].lease_until.getTime() > now.getTime()
      )
        throw new PipelineStepTransitionError('INVALID_TRANSITION');
    }
    let failureCode: string | null = null;
    if (command.type === 'fail' || command.type === 'retry') {
      failureCode = command.failureCode.trim();
      if (!failureCode)
        throw new PipelineStepTransitionError('INVALID_FAILURE_CODE');
    }
    if (
      target === 'queued' &&
      command.type !== 'retry' &&
      command.type !== 'expire_lease'
    )
      throw new PipelineStepTransitionError('ATTEMPT_OUTCOME_MISMATCH');

    const updated = await tx`
      UPDATE pipeline_attempts
      SET status = ${attemptStatus}, failure_code = ${failureCode},
          updated_at = clock_timestamp()
      WHERE id = ${attemptId} AND step_id = ${step.id} AND status = 'running'
      RETURNING id`;
    if (!updated[0])
      throw new PipelineStepTransitionError('ATTEMPT_NOT_ACTIVE');
  }
}
