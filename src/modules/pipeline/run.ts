import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import {
  type PipelineClock,
  type PipelineInputRef,
  PipelineStepStateService,
  type PipelineStepStatus,
  systemPipelineClock,
} from './step-state.js';

export class PipelineRunConflict extends Error {
  constructor() {
    super('IDEMPOTENCY_CONFLICT');
  }
}

export interface CreatePipelineRunInput {
  workId: string;
  initiatorId: string;
  operation: string;
  stage: string;
  requestKey: string | null;
  requestFingerprint: string;
  requestPayload: Record<string, unknown>;
  inputRefs?: PipelineInputRef[];
  mode?: 'automatic' | 'manual';
}

export interface PipelineRunAttemptView {
  attemptNo: number;
  status: string;
  workerId: string | null;
  leaseUntil: Date | null;
  heartbeatAt: Date | null;
  failureCode: string | null;
  progress: Record<string, unknown>;
}

export interface PipelineRunStepView {
  id: string;
  stage: string;
  mode: 'automatic' | 'manual';
  status: PipelineStepStatus;
  inputRefs: PipelineInputRef[];
  activeAttemptId: string | null;
  nextAttemptAt: Date | null;
  acceptedResultRef: PipelineInputRef | null;
  latestAttempt: PipelineRunAttemptView | null;
}

export interface PipelineRunView {
  id: string;
  workId: string;
  operation: string;
  status: PipelineStepStatus;
  createdAt: Date;
  steps: PipelineRunStepView[];
  statusUrl: string;
}

export interface CreatedPipelineRun {
  run: PipelineRunView;
  stepId: string;
  created: boolean;
}

interface RunRow {
  id: string;
  work_id: string;
  operation: string;
  initiator_id: string;
  request_key: string | null;
  request_fingerprint: string;
  request_payload: unknown;
  created_at: Date;
}

interface RunStepRow {
  id: string;
  run_id: string;
  stage: string;
  input_refs: unknown;
  mode: string;
  status: string;
  active_attempt_id: string | null;
  next_attempt_at: Date | null;
  accepted_result_ref: unknown;
  created_at: Date;
  attempt_no: number | null;
  attempt_status: string | null;
  worker_id: string | null;
  lease_until: Date | null;
  heartbeat_at: Date | null;
  failure_code: string | null;
  progress: unknown;
}

function requireText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`INVALID_${label}`);
  return normalized;
}

function parseInputRef(value: unknown): PipelineInputRef {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('INVALID_PIPELINE_INPUT_REF');
  const ref = value as Record<string, unknown>;
  if (
    typeof ref.id !== 'string' ||
    !ref.id ||
    !Number.isSafeInteger(ref.revision) ||
    (ref.revision as number) < 1
  )
    throw new Error('INVALID_PIPELINE_INPUT_REF');
  return { id: ref.id, revision: ref.revision as number };
}

function parseInputRefs(value: unknown): PipelineInputRef[] {
  if (!Array.isArray(value)) throw new Error('INVALID_PIPELINE_INPUT_REFS');
  return value.map(parseInputRef);
}

function parseAcceptedResultRef(value: unknown): PipelineInputRef | null {
  return value === null ? null : parseInputRef(value);
}

function isStepStatus(value: string): value is PipelineStepStatus {
  return [
    'pending',
    'queued',
    'running',
    'waiting_manual',
    'waiting_review',
    'succeeded',
    'failed',
    'skipped',
    'cancelled',
  ].includes(value);
}

function aggregateStatus(statuses: PipelineStepStatus[]): PipelineStepStatus {
  if (statuses.length === 0) return 'pending';
  for (const status of [
    'running',
    'queued',
    'waiting_review',
    'waiting_manual',
    'pending',
    'failed',
    'cancelled',
  ] as const)
    if (statuses.includes(status)) return status;
  return 'succeeded';
}

function toStepView(row: RunStepRow): PipelineRunStepView {
  if (
    !isStepStatus(row.status) ||
    (row.mode !== 'automatic' && row.mode !== 'manual')
  )
    throw new Error('INVALID_PIPELINE_STEP');
  return {
    id: row.id,
    stage: row.stage,
    mode: row.mode,
    status: row.status,
    inputRefs: parseInputRefs(row.input_refs),
    activeAttemptId: row.active_attempt_id,
    nextAttemptAt: row.next_attempt_at,
    acceptedResultRef: parseAcceptedResultRef(row.accepted_result_ref),
    latestAttempt:
      row.attempt_no === null || row.attempt_status === null
        ? null
        : {
            attemptNo: row.attempt_no,
            status: row.attempt_status,
            workerId: row.worker_id,
            leaseUntil: row.lease_until,
            heartbeatAt: row.heartbeat_at,
            failureCode: row.failure_code,
            progress:
              row.progress &&
              typeof row.progress === 'object' &&
              !Array.isArray(row.progress)
                ? (row.progress as Record<string, unknown>)
                : {},
          },
  };
}

export class PipelineRunService {
  private readonly clock: PipelineClock;
  private readonly state: PipelineStepStateService;

  constructor(
    private readonly db: Sql,
    options: { clock?: PipelineClock; state?: PipelineStepStateService } = {},
  ) {
    this.clock = options.clock ?? systemPipelineClock;
    this.state =
      options.state ?? new PipelineStepStateService(db, undefined, this.clock);
  }

  async create(input: CreatePipelineRunInput): Promise<CreatedPipelineRun> {
    const workId = requireText(input.workId, 'WORK_ID');
    const initiatorId = requireText(input.initiatorId, 'INITIATOR');
    const operation = requireText(input.operation, 'OPERATION');
    const stage = requireText(input.stage, 'STAGE');
    const requestFingerprint = requireText(
      input.requestFingerprint,
      'REQUEST_FINGERPRINT',
    );
    const requestKey = input.requestKey?.trim() || null;
    if (
      !input.requestPayload ||
      typeof input.requestPayload !== 'object' ||
      Array.isArray(input.requestPayload)
    )
      throw new Error('INVALID_REQUEST_PAYLOAD');
    const inputRefs = input.inputRefs ?? [];
    const mode = input.mode ?? 'automatic';
    const runId = `run-${randomUUID()}`;
    const stepId = `step-${randomUUID()}`;
    const now = this.clock.now();

    try {
      await this.db.begin(async (tx) => {
        await tx`
          INSERT INTO pipeline_runs
            (id, work_id, operation, request_key, request_fingerprint,
             initiator_id, request_payload)
          VALUES
            (${runId}, ${workId}, ${operation}, ${requestKey},
             ${requestFingerprint}, ${initiatorId},
             ${tx.json(input.requestPayload)})`;
        await tx`
          INSERT INTO pipeline_steps
            (id, run_id, stage, input_refs, mode, status)
          VALUES
            (${stepId}, ${runId}, ${stage}, ${tx.json(inputRefs)}, ${mode},
             'pending')`;
        await this.state.transitionInTransaction(
          tx,
          stepId,
          { type: 'queue' },
          now,
        );
      });
    } catch (error) {
      if (requestKey && (error as { code?: string }).code === '23505') {
        const existing = await this.findByRequestKey(
          workId,
          operation,
          initiatorId,
          requestKey,
        );
        if (existing) {
          if (existing.request_fingerprint !== requestFingerprint)
            throw new PipelineRunConflict();
          const run = await this.get(existing.id, initiatorId);
          const firstStep = run?.steps[0];
          if (!run || !firstStep) throw error;
          return { run, stepId: firstStep.id, created: false };
        }
      }
      throw error;
    }

    const run = await this.get(runId, initiatorId);
    if (!run) throw new Error('PIPELINE_RUN_NOT_FOUND');
    return { run, stepId, created: true };
  }

  async get(runId: string, actorId: string): Promise<PipelineRunView | null> {
    const runs = await this.db<RunRow[]>`
      SELECT r.id, r.work_id, r.operation, r.initiator_id, r.request_key,
             r.request_fingerprint, r.request_payload, r.created_at
      FROM pipeline_runs r
      JOIN works w ON w.id = r.work_id
      WHERE r.id = ${runId} AND w.owner_id = ${actorId}`;
    const run = runs[0];
    if (!run) return null;
    const rows = await this.db<RunStepRow[]>`
      SELECT s.id, s.run_id, s.stage, s.input_refs, s.mode, s.status,
             s.active_attempt_id, s.next_attempt_at, s.accepted_result_ref,
             s.created_at, a.attempt_no, a.status AS attempt_status,
             a.worker_id, a.lease_until, a.heartbeat_at, a.failure_code,
             a.progress
      FROM pipeline_steps s
      LEFT JOIN LATERAL (
        SELECT attempt_no, status, worker_id, lease_until, heartbeat_at,
               failure_code, progress
        FROM pipeline_attempts
        WHERE step_id = s.id
        ORDER BY attempt_no DESC
        LIMIT 1
      ) a ON true
      WHERE s.run_id = ${run.id}
      ORDER BY s.created_at, s.id`;
    const steps = rows.map(toStepView);
    return {
      id: run.id,
      workId: run.work_id,
      operation: run.operation,
      status: aggregateStatus(steps.map((step) => step.status)),
      createdAt: run.created_at,
      steps,
      statusUrl: `/api/v1/runs/${encodeURIComponent(run.id)}`,
    };
  }

  private async findByRequestKey(
    workId: string,
    operation: string,
    initiatorId: string,
    requestKey: string,
  ): Promise<RunRow | undefined> {
    const rows = await this.db<RunRow[]>`
      SELECT id, work_id, operation, initiator_id, request_key,
             request_fingerprint, request_payload, created_at
      FROM pipeline_runs
      WHERE work_id = ${workId} AND operation = ${operation}
        AND initiator_id = ${initiatorId} AND request_key = ${requestKey}`;
    return rows[0];
  }
}
