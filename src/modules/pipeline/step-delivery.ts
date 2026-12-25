import type { Sql } from 'postgres';
import {
  type PipelineClock,
  PipelineStepTransitionError,
  systemPipelineClock,
} from './step-state.js';

export interface PipelineStepQueue {
  enqueue(stepId: string): Promise<void>;
}

export interface PipelineStepDeliveryServiceOptions {
  clock?: PipelineClock;
}

export interface PipelineStepReconciliationResult {
  enqueuedStepIds: string[];
}

interface DeliverableStepRow {
  id: string;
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

export class PipelineStepDeliveryService {
  private readonly clock: PipelineClock;

  constructor(
    private readonly db: Sql,
    private readonly queue: PipelineStepQueue,
    options: PipelineStepDeliveryServiceOptions = {},
  ) {
    this.clock = options.clock ?? systemPipelineClock;
  }

  async deliver(
    stepId: string,
    now: Date = readNow(this.clock),
  ): Promise<boolean> {
    const at = requireNow(now);
    const rows = await this.db<DeliverableStepRow[]>`
      SELECT id
      FROM pipeline_steps
      WHERE id = ${stepId}
        AND status = 'queued'
        AND (next_attempt_at IS NULL OR next_attempt_at <= ${at})
      LIMIT 1`;
    const step = rows[0];
    if (!step) return false;
    await this.queue.enqueue(step.id);
    return true;
  }

  async reconcile(
    now: Date = readNow(this.clock),
  ): Promise<PipelineStepReconciliationResult> {
    const at = requireNow(now);
    const rows = await this.db<DeliverableStepRow[]>`
      SELECT id
      FROM pipeline_steps
      WHERE status = 'queued'
        AND (next_attempt_at IS NULL OR next_attempt_at <= ${at})
      ORDER BY next_attempt_at, created_at, id`;
    const enqueuedStepIds: string[] = [];
    for (const row of rows) {
      await this.queue.enqueue(row.id);
      enqueuedStepIds.push(row.id);
    }
    return { enqueuedStepIds };
  }
}
