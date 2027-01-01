import { setTimeout as delay } from 'node:timers/promises';
import type { Sql } from 'postgres';
import {
  RecognitionScopeError,
  type RecognitionScopeService,
} from '../transcription/recognition-scope.js';
import { RecognitionError } from '../transcription/recognition-types.js';

interface RecognizingRun {
  id: string;
  actorId: string;
  sourceWorkId: string;
  sourceArtifactId: string;
  recognitionRunId: string | null;
  generation: number;
}

interface RecognizedRunConsumer {
  resumeAfterRecognition(
    runId: string,
    actorId: string,
    transcriptId: string,
    revision: number,
  ): Promise<unknown>;
}

export class WorkspaceRecognitionDispatcher {
  constructor(
    private readonly sql: Sql,
    private readonly recognition: Pick<
      RecognitionScopeService,
      'execute' | 'getOperation' | 'cancel'
    >,
    private readonly consumer: RecognizedRunConsumer,
  ) {}

  async run(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await this.dispatch();
      } catch {
        if (!signal.aborted)
          process.stderr.write(
            'ClipFlow workspace recognition dispatch will retry\n',
          );
      }
      try {
        await delay(1500, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }

  async dispatch() {
    const runs = await this.sql<RecognizingRun[]>`
      select id, actor_id as "actorId", source_work_id as "sourceWorkId",
        source_artifact_id as "sourceArtifactId",
        recognition_run_id as "recognitionRunId",
        recognition_generation as generation
      from workspace_runs where status = 'recognizing'
      order by recognition_run_id nulls first, created_at, id limit 50`;
    for (const run of runs) {
      try {
        await this.advance(run);
      } catch (error) {
        if (
          error instanceof RecognitionScopeError ||
          error instanceof RecognitionError
        ) {
          await this.fail(run, error.code);
        } else {
          process.stderr.write(
            'ClipFlow workspace recognition transition will retry\n',
          );
        }
      }
    }
  }

  private async advance(run: RecognizingRun) {
    const { id, actorId, sourceWorkId, sourceArtifactId, generation } = run;
    if (!run.recognitionRunId) {
      const { operation } = await this.recognition.execute({
        workId: sourceWorkId,
        actorId,
        sourceArtifactId,
        mode: 'full',
        idempotencyKey: `workspace-recognition-${id}-${generation}`,
      });
      const attached = await this.sql`
        update workspace_runs set recognition_run_id = ${operation.id}, updated_at = now()
        where id = ${id} and status = 'recognizing'
          and recognition_generation = ${generation}
          and recognition_run_id is null returning id`;
      if (attached.length === 0) {
        const [stale] = await this.sql`
          select id from workspace_runs where id = ${id}
            and (status = 'stopped' or recognition_generation <> ${generation})`;
        if (stale)
          await this.recognition.cancel(sourceWorkId, actorId, operation.id);
      }
      return;
    }
    const operation = await this.recognition.getOperation(
      sourceWorkId,
      actorId,
      run.recognitionRunId,
    );
    if (['failed', 'skipped', 'cancelled'].includes(operation.status)) {
      await this.fail(
        run,
        operation.error?.code ?? 'WORKSPACE_RECOGNITION_FAILED',
      );
      return;
    }
    if (operation.status !== 'succeeded') return;
    if (!operation.resultRef || operation.resultState === 'empty') {
      await this.fail(run, 'WORKSPACE_RECOGNITION_EMPTY');
      return;
    }
    await this.consumer.resumeAfterRecognition(
      id,
      actorId,
      operation.resultRef.transcriptId,
      operation.resultRef.revision,
    );
  }

  private async fail(run: RecognizingRun, code: string) {
    await this.sql`
      update workspace_runs
      set status = 'failed', recognition_error_code = ${code}, updated_at = now()
      where id = ${run.id} and status = 'recognizing'
        and recognition_generation = ${run.generation}`;
  }
}
