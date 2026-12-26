import type { RemoteFileImporter } from '../sources/remote-file-import.js';
import {
  type RemoteImportJob,
  type RemoteImportRepository,
  RemoteSourceError,
} from '../sources/remote-source.js';
import type { PipelineFailureReport } from './step-retry.js';
import type { PipelineInputRef } from './step-state.js';
import {
  PipelineExecutionError,
  type PipelineStepExecutionContext,
} from './worker-runner.js';

type RemoteFetchFailureCode = ConstructorParameters<
  typeof RemoteSourceError
>[0];

const nonRetryableSourceCodes = new Set<RemoteFetchFailureCode>([
  'SOURCE_INVALID_URL',
  'SOURCE_HOST_BLOCKED',
  'SOURCE_REDIRECT_LIMIT',
  'SOURCE_REDIRECT_INVALID',
  'SOURCE_LIMIT_EXCEEDED',
  'SOURCE_UNSUPPORTED_ENCODING',
  'SOURCE_URL_EXPIRED',
  'SOURCE_NOT_FOUND',
  'SOURCE_RESPONSE_NOT_MEDIA',
  'CORRUPT_MEDIA',
  'SOURCE_RANGE_CONFLICT',
  'SOURCE_UPSTREAM_REJECTED',
  'SOURCE_NOT_CONFIGURED',
  'SOURCE_CREDENTIAL_INVALID',
  'SOURCE_IMPORT_NOT_FOUND',
  'SOURCE_IDEMPOTENCY_CONFLICT',
  'SOURCE_INVALID_REQUEST',
]);

function classifyRemoteFailure(error: unknown): PipelineFailureReport {
  if (error instanceof RemoteSourceError) {
    if (error.retryable && !nonRetryableSourceCodes.has(error.code))
      return { category: 'transient', code: error.code };
    if (
      error.code === 'CORRUPT_MEDIA' ||
      error.code === 'SOURCE_RESPONSE_NOT_MEDIA' ||
      error.code === 'SOURCE_RANGE_CONFLICT'
    )
      return { category: 'validation', code: error.code };
    return { category: 'permanent', code: error.code };
  }
  if (error instanceof PipelineExecutionError) return error.failure;
  return { category: 'transient', code: 'REMOTE_FETCH_FAILED' };
}

function failureFromTerminalJob(job: RemoteImportJob): PipelineExecutionError {
  const code = job.failureCode ?? 'REMOTE_FETCH_FAILED';
  const retryable = !nonRetryableSourceCodes.has(
    code as RemoteFetchFailureCode,
  );
  return new PipelineExecutionError(
    retryable
      ? { category: 'transient', code }
      : { category: 'permanent', code },
  );
}

export class BackgroundRemoteImportHandler {
  constructor(
    private readonly imports: RemoteImportRepository,
    private readonly importer: Pick<RemoteFileImporter, 'run'>,
    private readonly maxAttempts: number = 4,
  ) {
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1)
      throw new RangeError('maxAttempts must be a positive safe integer');
  }

  async execute(
    context: PipelineStepExecutionContext,
  ): Promise<PipelineInputRef> {
    const job = await this.imports.findByStepId(context.stepId);
    if (!job)
      throw new PipelineExecutionError({
        category: 'permanent',
        code: 'SOURCE_IMPORT_NOT_FOUND',
      });
    if (job.status === 'accepted' && job.artifactId)
      return { id: job.artifactId, revision: 1 };
    if (job.status === 'failed' || job.status === 'expired')
      throw failureFromTerminalJob(job);

    try {
      const result = await this.importer.run(job, {
        stepId: context.stepId,
        attemptId: context.attemptId,
        attemptNo: context.attemptNo,
        workerId: context.workerId,
        signal: context.signal,
        maxAttempts: this.maxAttempts,
      });
      return { id: result.artifactId, revision: 1 };
    } catch (error) {
      throw new PipelineExecutionError(classifyRemoteFailure(error));
    }
  }
}
