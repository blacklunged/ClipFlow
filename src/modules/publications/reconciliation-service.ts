import { randomUUID } from 'node:crypto';
import {
  PublicationDomainError,
  type Publication,
  transitionPublication,
} from './model.js';
import { OAuthError } from './oauth.js';
import {
  type ClipUploadSourceResolver,
  PublicationUploadError,
  type PublicationReconciliationRepository,
} from './publication-upload-repository.js';
import type { UploadAccessTokenProvider } from './upload-service.js';
import {
  type InsertVideoOutcome,
  validateVideoUploadMetadata,
  type VideoUploadMetadata,
  VideoUploadError,
  type VideoUploadProvider,
} from './video-upload-provider.js';

// Reconciliation and channel control for the publication contour (B05.06).
//
// Once an upload starts the outcome can be unknown (timeout or lost response).
// The upload service already moves such a row to `reconcile_required` and
// stores the resumable session as ciphertext. This service closes the loop:
//
//  * `resolveUnknownOutcome` resumes the stored resumable session and links the
//    external id when the platform finally answers. It never opens a fresh
//    upload, so a retry cannot create a second video.
//  * `linkKnownVideo` re-links an external id an operator already recovered
//    from the channel, which is the only other way to leave `reconcile_required`
//    without a fresh insert.
//  * `stopChannel` marks an account restricted and stops its scheduled queue
//    when authorization expires or the platform confirms a restriction.
//
// Every transition is written to `publication_events`. A restriction or a
// deletion is terminal: nothing here ever re-uploads a stopped publication.

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type ReconciliationStatus =
  'processing' | 'published' | 'reconcile_required' | 'restricted' | 'skipped';

export interface PublicationReconciliationResult {
  readonly status: ReconciliationStatus;
  readonly publication: Publication;
  readonly videoId: string | null;
  readonly failureCode: string | null;
}

export interface PublicationReconciliationServiceOptions {
  readonly repository: PublicationReconciliationRepository;
  readonly sources: ClipUploadSourceResolver;
  readonly provider: VideoUploadProvider;
  readonly accessTokens: UploadAccessTokenProvider;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

function requireIdentifier(value: string, field: string): void {
  if (!identifier.test(value))
    throw new PublicationDomainError('INVALID_PUBLICATION', field);
}

function isAbort(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

export class PublicationReconciliationService {
  private readonly repository: PublicationReconciliationRepository;
  private readonly sources: ClipUploadSourceResolver;
  private readonly provider: VideoUploadProvider;
  private readonly accessTokens: UploadAccessTokenProvider;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(options: PublicationReconciliationServiceOptions) {
    this.repository = options.repository;
    this.sources = options.sources;
    this.provider = options.provider;
    this.accessTokens = options.accessTokens;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => randomUUID());
  }

  // Confirms reconciliation with an external id the operator already has. This
  // is the manual path out of `reconcile_required`; it never calls the platform.
  async linkKnownVideo(input: {
    readonly publicationId: string;
    readonly videoId: string;
    readonly actorId: string;
    readonly reason: string;
  }): Promise<PublicationReconciliationResult> {
    requireIdentifier(input.videoId, 'videoId');
    requireIdentifier(input.actorId, 'actorId');
    const reason = input.reason.trim();
    if (reason.length === 0 || reason.length > 2000)
      throw new PublicationDomainError('INVALID_PUBLICATION', 'reason');
    const loaded = await this.repository.load(input.publicationId);
    if (!loaded)
      throw new PublicationUploadError(
        'PUBLICATION_NOT_FOUND',
        input.publicationId,
      );
    let publication = loaded.publication;
    if (
      publication.state === 'processing' ||
      publication.state === 'published'
    ) {
      if (publication.externalVideoId === input.videoId)
        return {
          status: 'skipped',
          publication,
          videoId: input.videoId,
          failureCode: null,
        };
      throw new PublicationDomainError(
        'INVALID_TRANSITION',
        `${publication.state}->processing`,
      );
    }
    if (publication.state !== 'reconcile_required')
      throw new PublicationDomainError('INVALID_TRANSITION', publication.state);
    const from = publication.state;
    publication = transitionPublication(publication, 'processing', {
      externalVideoId: input.videoId,
      reconciliationConfirmed: true,
    });
    const nowUtc = this.now().toISOString();
    await this.repository.savePublication(publication, nowUtc);
    await this.clearReconcileSessions(input.publicationId);
    await this.appendEvent(
      publication.id,
      null,
      'reconciliation_confirmed',
      from,
      'processing',
      input.actorId,
      { videoId: input.videoId, reason },
    );
    return {
      status: 'processing',
      publication,
      videoId: input.videoId,
      failureCode: null,
    };
  }

  // Resumes the stored resumable session for an unknown-outcome upload. Without
  // a stored session or a usable credential the row stays `reconcile_required`
  // (or `restricted` when the channel must be re-authorized); a fresh insert is
  // never started.
  async resolveUnknownOutcome(input: {
    readonly publicationId: string;
    readonly workerId: string;
    readonly signal?: AbortSignal;
  }): Promise<PublicationReconciliationResult> {
    const loaded = await this.repository.load(input.publicationId);
    if (!loaded)
      throw new PublicationUploadError(
        'PUBLICATION_NOT_FOUND',
        input.publicationId,
      );
    let publication = loaded.publication;
    if (publication.state !== 'reconcile_required')
      return {
        status: 'skipped',
        publication,
        videoId: publication.externalVideoId,
        failureCode: null,
      };
    const attempts = await this.repository.loadAttempts(input.publicationId);
    const reconcileAttempt = [...attempts]
      .reverse()
      .find((attempt) => attempt.state === 'reconcile_required');
    const session = reconcileAttempt
      ? await this.repository.loadUploadSession(reconcileAttempt.id)
      : undefined;
    if (!reconcileAttempt || !session) {
      await this.appendEvent(
        publication.id,
        null,
        'reconciliation_unresolved',
        publication.state,
        publication.state,
        input.workerId,
        { reason: 'NO_SESSION' },
      );
      return {
        status: 'reconcile_required',
        publication,
        videoId: null,
        failureCode: 'YOUTUBE_RECONCILE_REQUIRED',
      };
    }

    let accessToken: string;
    try {
      accessToken = await this.accessTokens.ensureAccessToken(
        publication.accountId,
      );
    } catch {
      return this.stopReconcileForAuthorization(
        publication,
        reconcileAttempt.id,
        input.workerId,
      );
    }

    let metadata: VideoUploadMetadata;
    try {
      metadata = validateVideoUploadMetadata(loaded.metadata);
    } catch {
      await this.appendEvent(
        publication.id,
        reconcileAttempt.id,
        'reconciliation_unresolved',
        publication.state,
        publication.state,
        input.workerId,
        { reason: 'INVALID_METADATA' },
      );
      return {
        status: 'reconcile_required',
        publication,
        videoId: null,
        failureCode: 'YOUTUBE_RECONCILE_REQUIRED',
      };
    }

    const source = await this.sources.resolve(publication.clipVersionId);
    if (!source) {
      await this.appendEvent(
        publication.id,
        reconcileAttempt.id,
        'reconciliation_unresolved',
        publication.state,
        publication.state,
        input.workerId,
        { reason: 'SOURCE_NOT_FOUND' },
      );
      return {
        status: 'reconcile_required',
        publication,
        videoId: null,
        failureCode: 'SOURCE_NOT_FOUND',
      };
    }

    let outcome: InsertVideoOutcome;
    try {
      outcome = await this.provider.insertVideo({
        accessToken,
        metadata,
        source,
        resume: {
          sessionUri: session.sessionUri,
          bytesUploaded: session.bytesUploaded,
        },
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (isAbort(error)) throw error;
      if (error instanceof OAuthError)
        return this.stopReconcileForAuthorization(
          publication,
          reconcileAttempt.id,
          input.workerId,
        );
      const reason =
        error instanceof VideoUploadError && error.code === 'YOUTUBE_NOT_FOUND'
          ? 'SESSION_EXPIRED'
          : 'PROVIDER_ERROR';
      await this.appendEvent(
        publication.id,
        reconcileAttempt.id,
        'reconciliation_unresolved',
        publication.state,
        publication.state,
        input.workerId,
        { reason },
      );
      return {
        status: 'reconcile_required',
        publication,
        videoId: null,
        failureCode: 'YOUTUBE_RECONCILE_REQUIRED',
      };
    }

    if (outcome.kind === 'reconcile_required') {
      await this.repository.saveUploadSession({
        attemptId: reconcileAttempt.id,
        publicationId: publication.id,
        session: {
          sessionUri: outcome.sessionUri,
          bytesUploaded: outcome.bytesUploaded,
        },
        nowUtc: this.now().toISOString(),
      });
      await this.appendEvent(
        publication.id,
        reconcileAttempt.id,
        'reconciliation_unresolved',
        publication.state,
        publication.state,
        input.workerId,
        { reason: 'STILL_UNKNOWN', bytesUploaded: outcome.bytesUploaded },
      );
      return {
        status: 'reconcile_required',
        publication,
        videoId: null,
        failureCode: 'YOUTUBE_RECONCILE_REQUIRED',
      };
    }

    const from = publication.state;
    const nowUtc = this.now().toISOString();
    const nextState =
      outcome.uploadStatus === 'processed' ? 'published' : 'processing';
    publication = transitionPublication(publication, nextState, {
      externalVideoId: outcome.videoId,
      reconciliationConfirmed: true,
      ...(nextState === 'published' ? { publishedAtUtc: nowUtc } : {}),
    });
    await this.repository.savePublication(publication, nowUtc);
    await this.repository.clearUploadSession(reconcileAttempt.id);
    await this.appendEvent(
      publication.id,
      reconcileAttempt.id,
      'reconciliation_resumed',
      from,
      nextState,
      input.workerId,
      { videoId: outcome.videoId },
    );
    return {
      status: nextState === 'published' ? 'published' : 'processing',
      publication,
      videoId: outcome.videoId,
      failureCode: null,
    };
  }

  // Stops a channel and everything not yet started on it. This is the operator
  // control for an expired authorization or a confirmed platform restriction;
  // already published rows are never touched and never re-published.
  async stopChannel(input: {
    readonly accountId: string;
    readonly actorId: string;
    readonly reason: string;
    readonly status: 'restricted' | 'authorization_required';
  }): Promise<{ readonly stopped: number }> {
    requireIdentifier(input.accountId, 'accountId');
    requireIdentifier(input.actorId, 'actorId');
    const reason = input.reason.trim();
    if (reason.length === 0 || reason.length > 2000)
      throw new PublicationDomainError('INVALID_PUBLICATION', 'reason');
    const nowUtc = this.now().toISOString();
    await this.repository.setAccountStatus(
      input.accountId,
      input.status,
      nowUtc,
    );
    const ids = await this.repository.listScheduledPublicationIdsByAccount(
      input.accountId,
    );
    let stopped = 0;
    for (const publicationId of ids) {
      const loaded = await this.repository.load(publicationId);
      if (loaded?.publication.state !== 'scheduled') continue;
      const publication = transitionPublication(
        loaded.publication,
        'restricted',
      );
      await this.repository.savePublication(publication, nowUtc);
      await this.appendEvent(
        publication.id,
        null,
        'channel_stopped',
        'scheduled',
        'restricted',
        input.actorId,
        { reason, status: input.status },
      );
      stopped += 1;
    }
    return { stopped };
  }

  private async stopReconcileForAuthorization(
    publication: Publication,
    attemptId: string,
    actorId: string,
  ): Promise<PublicationReconciliationResult> {
    const nowUtc = this.now().toISOString();
    await this.repository.setAccountStatus(
      publication.accountId,
      'authorization_required',
      nowUtc,
    );
    const from = publication.state;
    const restricted = transitionPublication(publication, 'restricted');
    await this.repository.savePublication(restricted, nowUtc);
    await this.appendEvent(
      restricted.id,
      attemptId,
      'platform_authorization_expired',
      from,
      'restricted',
      actorId,
      { reason: 'AUTHORIZATION_EXPIRED' },
    );
    return {
      status: 'restricted',
      publication: restricted,
      videoId: publication.externalVideoId,
      failureCode: 'YOUTUBE_AUTH_REQUIRED',
    };
  }

  private async clearReconcileSessions(publicationId: string): Promise<void> {
    const attempts = await this.repository.loadAttempts(publicationId);
    for (const attempt of attempts) {
      if (attempt.state === 'reconcile_required')
        await this.repository.clearUploadSession(attempt.id);
    }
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
