import { type MediaIntake, MediaIntakeError } from './media-intake.js';
import { MediaValidationError } from './media-validator.js';
import {
  RemoteSourceError,
  type RemoteImportCheckpoint,
  type RemoteImportJob,
  type RemoteImportRepository,
  type RemoteSourceHttpClient,
  type SourceCredentialCodec,
  type SourceRepository,
  type SourceUrlNormalizer,
} from './remote-source.js';
import type {
  ResumableObjectStager,
  ResumableStagedObject,
} from './resumable-object-stager.js';

export interface RemoteFileImportOptions {
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly now?: () => Date;
}

function asRemoteError(
  error: unknown,
  signal?: AbortSignal,
): RemoteSourceError {
  if (error instanceof RemoteSourceError) return error;
  if (signal?.aborted) return new RemoteSourceError('SOURCE_ABORTED');
  if (error instanceof MediaValidationError) {
    if (error.code === 'ABORTED')
      return new RemoteSourceError('SOURCE_ABORTED');
    return new RemoteSourceError('CORRUPT_MEDIA', { retryable: false });
  }
  if (error instanceof MediaIntakeError)
    return new RemoteSourceError('CORRUPT_MEDIA', { retryable: false });
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT')
    return new RemoteSourceError('SOURCE_LIMIT_EXCEEDED', {
      retryable: false,
    });
  if (code === 'ABORT_ERR') return new RemoteSourceError('SOURCE_ABORTED');
  return new RemoteSourceError('SOURCE_TRANSPORT_ERROR');
}

function credentialCheckpoint(
  job: RemoteImportJob,
): RemoteImportCheckpoint | null {
  if (!job.stagingKey || !job.sha256) return null;
  return {
    stagingKey: job.stagingKey,
    bytesCommitted: job.bytesReceived,
    bytesConsumed: job.bytesConsumed,
    totalBytes: job.totalBytes,
    versionIdentity: job.versionIdentity,
    sha256: job.sha256,
  };
}

function stagedMetadata(
  job: RemoteImportJob,
  staged: ResumableStagedObject,
): Record<string, unknown> {
  return {
    sourceId: job.sourceId,
    remoteImportId: job.id,
    host: job.host,
    urlFingerprint: job.urlFingerprint,
    provider: job.provider,
    adapterVersion: job.adapterVersion,
    totalBytes: staged.totalBytes,
    versionIdentity: staged.versionIdentity,
    bytesConsumed: staged.bytesConsumed,
  };
}

export class RemoteFileImporter {
  private readonly now: () => Date;

  constructor(
    private readonly intake: MediaIntake,
    private readonly imports: RemoteImportRepository,
    private readonly sources: Pick<
      SourceRepository,
      'getCredential' | 'revokeCredential'
    >,
    private readonly codec: SourceCredentialCodec,
    private readonly http: RemoteSourceHttpClient,
    private readonly urls: SourceUrlNormalizer,
    private readonly stager: ResumableObjectStager,
    private readonly options: RemoteFileImportOptions,
  ) {
    if (
      !Number.isSafeInteger(options.maxBytes) ||
      options.maxBytes <= 0 ||
      !Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs <= 0 ||
      !Number.isSafeInteger(options.idleTimeoutMs) ||
      options.idleTimeoutMs <= 0
    )
      throw new RangeError('invalid remote file import limits');
    this.now = options.now ?? (() => new Date());
  }

  async run(
    initialJob: RemoteImportJob,
    signal?: AbortSignal,
  ): Promise<{ artifactId: string; sha256: string }> {
    if (signal?.aborted) throw new RemoteSourceError('SOURCE_ABORTED');
    const job = await this.imports.beginAttempt(initialJob.id, this.now());
    let lastCheckpoint = credentialCheckpoint(job);

    const discardTemps = async (extraKey?: string): Promise<void> => {
      const keys = new Set<string>();
      if (initialJob.stagingKey) keys.add(initialJob.stagingKey);
      if (lastCheckpoint?.stagingKey) keys.add(lastCheckpoint.stagingKey);
      if (extraKey) keys.add(extraKey);
      for (const key of keys)
        await this.stager.discard(key).catch(() => undefined);
    };

    try {
      const credential = await this.sources.getCredential(job.credentialId);
      if (!credential)
        throw new RemoteSourceError('SOURCE_CREDENTIAL_INVALID', {
          retryable: false,
        });
      let decodedUrl: string;
      try {
        decodedUrl = this.codec.decrypt(credential, {
          sourceId: job.sourceId,
          sourceRevision: job.sourceRevision,
          urlFingerprint: job.urlFingerprint,
        });
      } catch (error) {
        if (error instanceof RemoteSourceError) throw error;
        throw new RemoteSourceError('SOURCE_CREDENTIAL_INVALID', {
          retryable: false,
        });
      }
      const normalizedUrl = this.urls.normalize(decodedUrl).url;
      const deadlineAt = job.firstStartedAt
        ? new Date(job.firstStartedAt.getTime() + this.options.timeoutMs)
        : undefined;

      const staged = await this.stager.stage(
        (request) =>
          this.http.open({
            ...request,
            url: normalizedUrl,
          }),
        {
          checkpoint: lastCheckpoint,
          bytesConsumed: job.bytesConsumed,
          maxBytes: this.options.maxBytes,
          ...(deadlineAt ? { deadlineAt } : {}),
          idleTimeoutMs: this.options.idleTimeoutMs,
          ...(signal ? { signal } : {}),
          onCheckpoint: async (value) => {
            await this.imports.updateCheckpoint(job.id, value);
            lastCheckpoint = value;
          },
        },
      );

      await this.imports.markValidating(job.id);
      const accepted = await this.intake.accept({
        workId: job.workId,
        actorId: job.actorId,
        role: job.role,
        origin: 'remoteFile',
        originRef: `remote-import:${job.id}`,
        filename: job.filename,
        staged,
        metadata: stagedMetadata(job, staged),
        ...(signal ? { signal } : {}),
      });
      await this.imports.markAccepted(
        job.id,
        accepted.artifact.id,
        staged.sha256,
      );
      await this.stager.discard(staged.id).catch(() => undefined);
      await this.sources
        .revokeCredential(job.credentialId)
        .catch(() => undefined);
      return { artifactId: accepted.artifact.id, sha256: staged.sha256 };
    } catch (error) {
      const remoteError = asRemoteError(error, signal);
      if (remoteError.retryable) {
        await this.imports
          .markRetryableFailure(job.id, remoteError.code)
          .catch(() => undefined);
      } else {
        await discardTemps(lastCheckpoint?.stagingKey);
        const status =
          remoteError.code === 'SOURCE_URL_EXPIRED' ? 'expired' : 'failed';
        await this.imports.markTerminalFailure(
          job.id,
          status,
          remoteError.code,
        );
        await this.sources
          .revokeCredential(job.credentialId)
          .catch(() => undefined);
      }
      throw remoteError;
    }
  }
}
