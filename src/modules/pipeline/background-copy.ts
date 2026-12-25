import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { ObjectError } from '../sources/accepted-object.js';
import {
  type ChunkedUploadService,
  UploadError,
} from '../sources/chunked-upload.js';
import {
  type AcceptedMedia,
  MediaIntakeError,
} from '../sources/media-intake.js';
import { MediaValidationError } from '../sources/media-validator.js';
import { StageError } from '../sources/stage-object.js';
import type { PipelineRunService } from './run.js';
import type { PipelineFailureReport } from './step-retry.js';
import type { PipelineInputRef } from './step-state.js';
import {
  PipelineExecutionError,
  type PipelineStepExecutionContext,
} from './worker-runner.js';

interface CopyRunRow {
  work_id: string;
  initiator_id: string;
  request_payload: unknown;
}

interface CopyRequest extends Record<string, unknown> {
  kind: 'uploadCopy';
  uploadSessionId: string;
}

export interface BackgroundCopyView {
  runId: string;
  stepId: string;
  status: string;
  statusUrl: string;
}

function parseCopyRequest(value: unknown): CopyRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new PipelineExecutionError({
      category: 'permanent',
      code: 'INVALID_COPY_REQUEST',
    });
  const payload = value as Record<string, unknown>;
  if (
    payload.kind !== 'uploadCopy' ||
    typeof payload.uploadSessionId !== 'string' ||
    !payload.uploadSessionId
  )
    throw new PipelineExecutionError({
      category: 'permanent',
      code: 'INVALID_COPY_REQUEST',
    });
  return {
    kind: 'uploadCopy',
    uploadSessionId: payload.uploadSessionId,
  };
}

function classifyCopyFailure(error: unknown): PipelineFailureReport {
  if (error instanceof UploadError) {
    if (
      error.code === 'INCOMPLETE' ||
      error.code === 'INVALID_FILENAME' ||
      error.code === 'INVALID_ROLE' ||
      error.code === 'INVALID_SIZE' ||
      error.code === 'INVALID_CHUNK' ||
      error.code === 'CHUNK_SIZE_MISMATCH' ||
      error.code === 'CONFLICT' ||
      error.code === 'ALREADY_COMPLETED' ||
      error.code === 'NOT_FOUND' ||
      error.code === 'LIMIT_EXCEEDED'
    )
      return { category: 'permanent', code: `UPLOAD_${error.code}` };
    return { category: 'transient', code: `UPLOAD_${error.code}` };
  }
  if (error instanceof MediaValidationError)
    return { category: 'validation', code: error.code };
  if (error instanceof MediaIntakeError)
    return { category: 'validation', code: error.code };
  if (error instanceof StageError) {
    if (error.code === 'ABORTED')
      return { category: 'transient', code: 'COPY_ABORTED' };
    return { category: 'validation', code: error.code };
  }
  if (error instanceof ObjectError)
    return { category: 'permanent', code: `OBJECT_${error.code}` };
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (
    code === 'ENOSPC' ||
    code === 'EIO' ||
    code === 'EBUSY' ||
    code === 'EMFILE' ||
    code === 'ENFILE'
  )
    return { category: 'transient', code: `COPY_${code}` };
  return { category: 'transient', code: 'BACKGROUND_COPY_FAILED' };
}

function asExecutionError(
  error: unknown,
  signal: AbortSignal,
): PipelineExecutionError {
  if (error instanceof PipelineExecutionError) return error;
  if (signal.aborted) throw error;
  return new PipelineExecutionError(classifyCopyFailure(error));
}

export class BackgroundCopyService {
  constructor(
    private readonly uploads: Pick<ChunkedUploadService, 'get'>,
    private readonly runs: PipelineRunService,
  ) {}

  async enqueueUpload(
    workId: string,
    actorId: string,
    uploadSessionId: string,
  ): Promise<BackgroundCopyView> {
    const session = await this.uploads.get(uploadSessionId, actorId);
    if (session.workId !== workId) throw new UploadError('NOT_FOUND');
    if (session.missingChunks.length > 0)
      throw new UploadError(
        'INCOMPLETE',
        `missing chunks: ${session.missingChunks.join(', ')}`,
        { missingChunks: session.missingChunks },
      );

    const requestPayload: CopyRequest = {
      kind: 'uploadCopy',
      uploadSessionId: session.id,
    };
    const requestFingerprint = createHash('sha256')
      .update(JSON.stringify(requestPayload))
      .digest('hex');
    const created = await this.runs.create({
      workId,
      initiatorId: actorId,
      operation: 'copy',
      stage: 'copy',
      requestKey: `upload-session:${session.id}`,
      requestFingerprint,
      requestPayload,
      inputRefs: [],
    });
    return {
      runId: created.run.id,
      stepId: created.stepId,
      status: created.run.status,
      statusUrl: created.run.statusUrl,
    };
  }
}

export class BackgroundCopyHandler {
  constructor(
    private readonly db: Sql,
    private readonly uploads: Pick<ChunkedUploadService, 'get' | 'complete'>,
  ) {}

  async execute(
    context: PipelineStepExecutionContext,
  ): Promise<PipelineInputRef> {
    const rows = await this.db<CopyRunRow[]>`
      SELECT r.work_id, r.initiator_id, r.request_payload
      FROM pipeline_steps s
      JOIN pipeline_runs r ON r.id = s.run_id
      WHERE s.id = ${context.stepId}`;
    const run = rows[0];
    if (!run)
      throw new PipelineExecutionError({
        category: 'permanent',
        code: 'PIPELINE_RUN_NOT_FOUND',
      });
    const request = parseCopyRequest(run.request_payload);

    let media: AcceptedMedia;
    try {
      const session = await this.uploads.get(
        request.uploadSessionId,
        run.initiator_id,
      );
      if (session.workId !== run.work_id) throw new UploadError('NOT_FOUND');
      if (session.missingChunks.length > 0)
        throw new UploadError(
          'INCOMPLETE',
          `missing chunks: ${session.missingChunks.join(', ')}`,
        );
      ({ media } = await this.uploads.complete(
        request.uploadSessionId,
        run.initiator_id,
        context.signal,
      ));
    } catch (error) {
      throw asExecutionError(error, context.signal);
    }
    return { id: media.artifact.id, revision: 1 };
  }
}
