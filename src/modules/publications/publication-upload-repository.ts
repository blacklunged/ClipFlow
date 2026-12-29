import type { Publication, PublicationAttempt } from './model.js';
import type { SocialAccountStatus } from './oauth.js';
import type {
  VideoUploadMetadata,
  VideoUploadSource,
} from './video-upload-provider.js';

export interface LoadedPublication {
  readonly publication: Publication;
  readonly metadata: VideoUploadMetadata;
}

export interface PublicationEventInput {
  readonly id: string;
  readonly publicationId: string;
  readonly attemptId: string | null;
  readonly eventType: string;
  readonly fromState: Publication['state'] | null;
  readonly toState: Publication['state'] | null;
  readonly actorId: string | null;
  readonly payload: Record<string, unknown>;
  readonly nowUtc: string;
}

export interface PublicationUploadSession {
  readonly sessionUri: string;
  readonly bytesUploaded: number;
}

export interface PublicationAttemptStartedInput {
  readonly attempt: PublicationAttempt;
  readonly workerId: string;
  readonly leaseUntilUtc: string;
  readonly startedAtUtc: string;
}

export interface PublicationAttemptFinishedInput {
  readonly attemptId: string;
  readonly state: PublicationAttempt['state'];
  readonly externalVideoId: string | null;
  readonly failureCode: string | null;
  readonly finishedAtUtc: string;
}

// Persistence port for the upload contour. The session URI is a secret: an
// implementation must encrypt it (see the shared credential cipher) and never
// return it through operator-facing queries.
export interface PublicationUploadRepository {
  load(publicationId: string): Promise<LoadedPublication | undefined>;
  loadAttempts(publicationId: string): Promise<readonly PublicationAttempt[]>;
  savePublication(publication: Publication, nowUtc: string): Promise<void>;
  saveAttemptStarted(input: PublicationAttemptStartedInput): Promise<void>;
  saveAttemptFinished(input: PublicationAttemptFinishedInput): Promise<void>;
  appendEvent(event: PublicationEventInput): Promise<void>;
  saveUploadSession(input: {
    readonly attemptId: string;
    readonly publicationId: string;
    readonly session: PublicationUploadSession;
    readonly nowUtc: string;
  }): Promise<void>;
  loadUploadSession(
    attemptId: string,
  ): Promise<PublicationUploadSession | undefined>;
  clearUploadSession(attemptId: string): Promise<void>;
  setAccountStatus(
    accountId: string,
    status: SocialAccountStatus,
    nowUtc: string,
  ): Promise<void>;
}

// Resolves the immutable approved bytes for a clip version. The publish module
// never sees the object key, bucket or a public URL; the resolver returns a
// streaming view only.
export interface ClipUploadSourceResolver {
  resolve(clipVersionId: string): Promise<VideoUploadSource | undefined>;
}

export type PublicationUploadErrorCode =
  'PUBLICATION_NOT_FOUND' | 'SOURCE_NOT_FOUND' | 'RECONCILIATION_REQUIRED';

export class PublicationUploadError extends Error {
  constructor(
    readonly code: PublicationUploadErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'PublicationUploadError';
  }
}
