import { randomUUID } from 'node:crypto';
import {
  completeAttempt,
  PublicationDomainError,
  type Publication,
  type PublicationAttempt,
  startAttempt,
  transitionPublication,
} from './model.js';
import { OAuthError } from './oauth.js';
import {
  type ClipUploadSourceResolver,
  PublicationUploadError,
  type PublicationUploadRepository,
} from './publication-upload-repository.js';
import {
  classifyVideoStatus,
  type InsertVideoOutcome,
  validateVideoUploadMetadata,
  VideoUploadError,
  type VideoUploadProvider,
  type VideoUploadMetadata,
} from './video-upload-provider.js';

// Narrow view of OAuthService so the upload contour depends only on "give me a
// usable access token for this account". OAuthService satisfies it structurally.
export interface UploadAccessTokenProvider {
  ensureAccessToken(accountId: string): Promise<string>;
}

export interface PublicationUploadServiceOptions {
  readonly repository: PublicationUploadRepository;
  readonly sources: ClipUploadSourceResolver;
  readonly provider: VideoUploadProvider;
  readonly accessTokens: UploadAccessTokenProvider;
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly leaseMs?: number;
}

export interface RunUploadInput {
  readonly workerId: string;
  readonly signal?: AbortSignal;
}

export type PublicationUploadStatus =
  | 'published'
  | 'processing'
  | 'reconcile_required'
  | 'failed'
  | 'restricted'
  | 'skipped';

export interface PublicationUploadResult {
  readonly status: PublicationUploadStatus;
  readonly publication: Publication;
  readonly attempt: PublicationAttempt | null;
  readonly videoId: string | null;
  readonly failureCode: string | null;
}

// Drives exactly one upload attempt for a publication. A published, processing
// or reconcile_required publication never starts a second insert; the caller
// must reconcile or wait. Real quota reservation (B05.05) and title-based
// reconciliation (B05.06) sit above this service.
export class PublicationUploadService {
  private readonly repository: PublicationUploadRepository;
  private readonly sources: ClipUploadSourceResolver;
  private readonly provider: VideoUploadProvider;
  private readonly accessTokens: UploadAccessTokenProvider;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly leaseMs: number;

  constructor(options: PublicationUploadServiceOptions) {
    if (
      options.leaseMs !== undefined &&
      (!Number.isSafeInteger(options.leaseMs) || options.leaseMs <= 0)
    )
      throw new PublicationUploadError('PUBLICATION_NOT_FOUND', 'leaseMs');
    this.repository = options.repository;
    this.sources = options.sources;
    this.provider = options.provider;
    this.accessTokens = options.accessTokens;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => randomUUID());
    this.leaseMs = options.leaseMs ?? 15 * 60_000;
  }

  async runUpload(
    publicationId: string,
    input: RunUploadInput,
  ): Promise<PublicationUploadResult> {
    const loaded = await this.repository.load(publicationId);
    if (!loaded)
      throw new PublicationUploadError('PUBLICATION_NOT_FOUND', publicationId);
    let publication = loaded.publication;
    const now = this.now();
    const attempts = await this.repository.loadAttempts(publicationId);

    const cannotStart = blockingState(publication.state);
    if (cannotStart) return skipped(publication);
    if (attempts.some((attempt) => attempt.state === 'started'))
      throw new PublicationDomainError('ATTEMPT_CONFLICT', publicationId);

    if (publication.state !== 'uploading') {
      const from = publication.state;
      publication = transitionPublication(publication, 'uploading');
      await this.repository.savePublication(publication, now.toISOString());
      await this.appendEvent(
        publication.id,
        null,
        'upload_started',
        from,
        'uploading',
        input.workerId,
        {},
      );
    }

    const started = startAttempt(publication, attempts, {
      id: this.newId(),
      startedAtUtc: now.toISOString(),
    });
    publication = started.publication;
    const attempt = started.attempt;
    await this.repository.saveAttemptStarted({
      attempt,
      workerId: input.workerId,
      leaseUntilUtc: new Date(now.getTime() + this.leaseMs).toISOString(),
      startedAtUtc: now.toISOString(),
    });

    let accessToken: string;
    try {
      accessToken = await this.accessTokens.ensureAccessToken(
        publication.accountId,
      );
    } catch {
      return this.failAttempt(
        publication,
        attempt,
        'YOUTUBE_AUTH_REQUIRED',
        now,
      );
    }

    let metadata: VideoUploadMetadata;
    try {
      metadata = validateVideoUploadMetadata(loaded.metadata);
    } catch (error) {
      return this.failAttempt(publication, attempt, classifyError(error), now);
    }

    const source = await this.sources.resolve(publication.clipVersionId);
    if (!source)
      return this.failAttempt(publication, attempt, 'SOURCE_NOT_FOUND', now);
    if (source.sizeBytes > this.provider.maxUploadBytes)
      return this.failAttempt(publication, attempt, 'YOUTUBE_BAD_REQUEST', now);

    let outcome: InsertVideoOutcome;
    try {
      outcome = await this.provider.insertVideo({
        accessToken,
        metadata,
        source,
        signal: input.signal,
      });
    } catch (error) {
      if (isAbort(error)) throw error;
      return this.failAttempt(publication, attempt, classifyError(error), now);
    }

    if (outcome.kind === 'reconcile_required') {
      await this.repository.saveUploadSession({
        attemptId: attempt.id,
        publicationId: publication.id,
        session: {
          sessionUri: outcome.sessionUri,
          bytesUploaded: outcome.bytesUploaded,
        },
        nowUtc: now.toISOString(),
      });
      const finished = completeAttempt(attempt, 'reconcile_required', {
        finishedAtUtc: now.toISOString(),
      });
      await this.repository.saveAttemptFinished({
        attemptId: attempt.id,
        state: 'reconcile_required',
        externalVideoId: null,
        failureCode: 'YOUTUBE_RECONCILE_REQUIRED',
        finishedAtUtc: now.toISOString(),
      });
      const from = publication.state;
      publication = transitionPublication(publication, 'reconcile_required');
      await this.repository.savePublication(publication, now.toISOString());
      await this.appendEvent(
        publication.id,
        attempt.id,
        'upload_reconcile_required',
        from,
        'reconcile_required',
        input.workerId,
        { bytesUploaded: outcome.bytesUploaded },
      );
      return {
        status: 'reconcile_required',
        publication,
        attempt: finished,
        videoId: null,
        failureCode: 'YOUTUBE_RECONCILE_REQUIRED',
      };
    }

    const finished = completeAttempt(attempt, 'succeeded', {
      finishedAtUtc: now.toISOString(),
      externalVideoId: outcome.videoId,
    });
    await this.repository.saveAttemptFinished({
      attemptId: attempt.id,
      state: 'succeeded',
      externalVideoId: outcome.videoId,
      failureCode: null,
      finishedAtUtc: now.toISOString(),
    });
    await this.repository.clearUploadSession(attempt.id);
    const nextState =
      outcome.uploadStatus === 'processed' ? 'published' : 'processing';
    const from = publication.state;
    publication = transitionPublication(publication, nextState, {
      externalVideoId: outcome.videoId,
      ...(nextState === 'published'
        ? { publishedAtUtc: now.toISOString() }
        : {}),
    });
    await this.repository.savePublication(publication, now.toISOString());
    await this.appendEvent(
      publication.id,
      attempt.id,
      nextState === 'published' ? 'upload_published' : 'upload_processing',
      from,
      nextState,
      input.workerId,
      { videoId: outcome.videoId },
    );
    return {
      status: nextState === 'published' ? 'published' : 'processing',
      publication,
      attempt: finished,
      videoId: outcome.videoId,
      failureCode: null,
    };
  }

  // Polls the platform status for an already-inserted video and folds it back
  // into the publication state. Reconciliation without an external id is B05.06.
  async observe(
    publicationId: string,
    input: { readonly signal?: AbortSignal } = {},
  ): Promise<PublicationUploadResult> {
    const loaded = await this.repository.load(publicationId);
    if (!loaded)
      throw new PublicationUploadError('PUBLICATION_NOT_FOUND', publicationId);
    let publication = loaded.publication;
    const videoId = publication.externalVideoId;
    if (!videoId) {
      if (publication.state === 'reconcile_required')
        return {
          status: 'reconcile_required',
          publication,
          attempt: null,
          videoId: null,
          failureCode: 'YOUTUBE_RECONCILE_REQUIRED',
        };
      return skipped(publication);
    }

    let accessToken: string;
    try {
      accessToken = await this.accessTokens.ensureAccessToken(
        publication.accountId,
      );
    } catch {
      // An expired or revoked credential stops the channel queue (B05.06): the
      // account is marked so the scheduler stops claiming new rows, and the
      // attempt itself is left untouched for a later re-authorization.
      const now = this.now();
      await this.repository.setAccountStatus(
        publication.accountId,
        'authorization_required',
        now.toISOString(),
      );
      await this.appendEvent(
        publication.id,
        null,
        'platform_authorization_expired',
        publication.state,
        publication.state,
        'worker',
        { videoId },
      );
      return {
        status: 'skipped',
        publication,
        attempt: null,
        videoId,
        failureCode: 'YOUTUBE_AUTH_REQUIRED',
      };
    }
    const snapshot = await this.provider.getVideoStatus({
      accessToken,
      videoId,
      signal: input.signal,
    });
    if (!snapshot) return skipped(publication);

    const classification = classifyVideoStatus(snapshot);
    if (classification === 'processing')
      return {
        status: 'processing',
        publication,
        attempt: null,
        videoId,
        failureCode: null,
      };
    if (classification === publication.state)
      return {
        status: classification,
        publication,
        attempt: null,
        videoId,
        failureCode: null,
      };

    const now = this.now();
    const from = publication.state;
    publication = transitionPublication(publication, classification, {
      externalVideoId: videoId,
      ...(classification === 'published'
        ? { publishedAtUtc: now.toISOString() }
        : {}),
    });
    await this.repository.savePublication(publication, now.toISOString());
    // A confirmed platform restriction stops the whole channel queue. The row
    // is terminal, so a deletion or rejection never triggers re-publication.
    if (classification === 'restricted')
      await this.repository.setAccountStatus(
        publication.accountId,
        'restricted',
        now.toISOString(),
      );
    await this.appendEvent(
      publication.id,
      null,
      `video_${classification}`,
      from,
      classification,
      'worker',
      { videoId },
    );
    return {
      status: classification,
      publication,
      attempt: null,
      videoId,
      failureCode: classification === 'failed' ? 'YOUTUBE_FAILED' : null,
    };
  }

  private async failAttempt(
    publication: Publication,
    attempt: PublicationAttempt,
    failureCode: string,
    now: Date,
  ): Promise<PublicationUploadResult> {
    const restricted = failureCode === 'YOUTUBE_AUTH_REQUIRED';
    const finished = completeAttempt(attempt, 'failed', {
      finishedAtUtc: now.toISOString(),
    });
    await this.repository.saveAttemptFinished({
      attemptId: attempt.id,
      state: 'failed',
      externalVideoId: null,
      failureCode: sanitizeFailureCode(failureCode),
      finishedAtUtc: now.toISOString(),
    });
    const from = publication.state;
    const next = restricted ? 'restricted' : 'failed';
    publication = transitionPublication(publication, next);
    await this.repository.savePublication(publication, now.toISOString());
    if (restricted)
      await this.repository.setAccountStatus(
        publication.accountId,
        'authorization_required',
        now.toISOString(),
      );
    await this.appendEvent(
      publication.id,
      attempt.id,
      'upload_failed',
      from,
      next,
      'worker',
      { failureCode: sanitizeFailureCode(failureCode) },
    );
    return {
      status: next,
      publication,
      attempt: finished,
      videoId: null,
      failureCode: sanitizeFailureCode(failureCode),
    };
  }

  private async appendEvent(
    publicationId: string,
    attemptId: string | null,
    eventType: string,
    fromState: Publication['state'] | null,
    toState: Publication['state'] | null,
    actorId: string | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.repository.appendEvent({
      id: this.newId(),
      publicationId,
      attemptId,
      eventType,
      fromState,
      toState,
      actorId,
      payload,
      nowUtc: this.now().toISOString(),
    });
  }
}

function blockingState(state: Publication['state']): boolean {
  return (
    state === 'published' ||
    state === 'processing' ||
    state === 'reconcile_required' ||
    state === 'restricted'
  );
}

function skipped(publication: Publication): PublicationUploadResult {
  return {
    status: 'skipped',
    publication,
    attempt: null,
    videoId: publication.externalVideoId,
    failureCode: null,
  };
}

function classifyError(error: unknown): string {
  if (error instanceof VideoUploadError) return error.code;
  if (error instanceof OAuthError) return 'YOUTUBE_AUTH_REQUIRED';
  return 'YOUTUBE_TRANSIENT';
}

const failureCodePattern = /^[A-Z][A-Z0-9_]{0,63}$/;

// Provider codes match the DB pattern; anything else becomes a generic code so
// a bad value can never reach a constrained column.
function sanitizeFailureCode(code: string): string {
  return failureCodePattern.test(code) ? code : 'YOUTUBE_TRANSIENT';
}

function isAbort(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}
