import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeVideoUploadProvider } from './fake-video-upload-provider.js';
import type { Publication, PublicationAttempt } from './model.js';
import { OAuthError, type SocialAccountStatus } from './oauth.js';
import type {
  ClipUploadSourceResolver,
  LoadedPublication,
  PublicationAttemptFinishedInput,
  PublicationAttemptStartedInput,
  PublicationEventInput,
  PublicationUploadRepository,
  PublicationUploadSession,
} from './publication-upload-repository.js';
import {
  type UploadAccessTokenProvider,
  PublicationUploadService,
} from './upload-service.js';
import type {
  VideoUploadMetadata,
  VideoUploadSource,
} from './video-upload-provider.js';

const metadata: VideoUploadMetadata = {
  title: 'Pilot clip',
  description: 'Approved test version',
  tags: ['pilot'],
  categoryId: null,
  defaultLanguage: 'ru',
  defaultAudioLanguage: null,
  privacyStatus: 'private',
  publishAtUtc: null,
  selfDeclaredMadeForKids: false,
  containsSyntheticMedia: false,
  notifySubscribers: true,
};

function publication(overrides: Partial<Publication> = {}): Publication {
  return {
    id: 'pub-1',
    accountId: 'acc-1',
    clipVersionId: 'clip-1',
    overrideId: null,
    state: 'scheduled',
    scheduledAtUtc: '2026-12-29T00:00:00.000Z',
    timezone: 'Europe/Moscow',
    externalVideoId: null,
    createRevision: 1,
    scheduleRevision: 1,
    ...overrides,
  };
}

function source(bytes = new Uint8Array([1, 2, 3, 4])): VideoUploadSource {
  return {
    sizeBytes: bytes.byteLength,
    mediaType: 'video/mp4',
    async *open() {
      yield bytes;
    },
  };
}

class InMemoryRepository implements PublicationUploadRepository {
  readonly publications = new Map<string, Publication>();
  readonly metadataByPublication = new Map<string, VideoUploadMetadata>();
  readonly attempts = new Map<string, PublicationAttempt>();
  readonly sessions = new Map<string, PublicationUploadSession>();
  readonly events: PublicationEventInput[] = [];
  readonly accountStatus = new Map<string, SocialAccountStatus>();

  seed(value: Publication, meta: VideoUploadMetadata = metadata): void {
    this.publications.set(value.id, value);
    this.metadataByPublication.set(value.id, meta);
  }

  async load(publicationId: string): Promise<LoadedPublication | undefined> {
    const pub = this.publications.get(publicationId);
    const meta = this.metadataByPublication.get(publicationId);
    if (!pub || !meta) return undefined;
    return { publication: pub, metadata: meta };
  }

  async loadAttempts(
    publicationId: string,
  ): Promise<readonly PublicationAttempt[]> {
    return [...this.attempts.values()].filter(
      (attempt) => attempt.publicationId === publicationId,
    );
  }

  async savePublication(value: Publication): Promise<void> {
    this.publications.set(value.id, value);
  }

  async saveAttemptStarted(
    input: PublicationAttemptStartedInput,
  ): Promise<void> {
    this.attempts.set(input.attempt.id, input.attempt);
  }

  async saveAttemptFinished(
    input: PublicationAttemptFinishedInput,
  ): Promise<void> {
    const current = this.attempts.get(input.attemptId);
    if (!current) throw new Error('attempt not found');
    this.attempts.set(input.attemptId, {
      ...current,
      state: input.state,
      externalVideoId: input.externalVideoId,
      finishedAtUtc: input.finishedAtUtc,
    });
  }

  async appendEvent(event: PublicationEventInput): Promise<void> {
    this.events.push(event);
  }

  async saveUploadSession(input: {
    attemptId: string;
    session: PublicationUploadSession;
  }): Promise<void> {
    this.sessions.set(input.attemptId, input.session);
  }

  async loadUploadSession(
    attemptId: string,
  ): Promise<PublicationUploadSession | undefined> {
    return this.sessions.get(attemptId);
  }

  async clearUploadSession(attemptId: string): Promise<void> {
    this.sessions.delete(attemptId);
  }

  async setAccountStatus(
    accountId: string,
    status: SocialAccountStatus,
  ): Promise<void> {
    this.accountStatus.set(accountId, status);
  }
}

class StubAccessTokens implements UploadAccessTokenProvider {
  constructor(private readonly token: string | Error = 'access-token') {}
  async ensureAccessToken(): Promise<string> {
    if (this.token instanceof Error) throw this.token;
    return this.token;
  }
}

class StubSources implements ClipUploadSourceResolver {
  constructor(private readonly value: VideoUploadSource | undefined) {}
  async resolve(): Promise<VideoUploadSource | undefined> {
    return this.value;
  }
}

function service(
  repository: InMemoryRepository,
  provider: FakeVideoUploadProvider,
  sources: ClipUploadSourceResolver = new StubSources(source()),
  accessTokens: UploadAccessTokenProvider = new StubAccessTokens(),
): PublicationUploadService {
  let counter = 0;
  return new PublicationUploadService({
    repository,
    provider,
    sources,
    accessTokens,
    now: () => new Date('2026-12-29T09:00:00.000Z'),
    newId: () => `id-${++counter}`,
  });
}

describe('publication upload service', () => {
  it('runs one attempt and stores the external video id', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication());
    const provider = new FakeVideoUploadProvider({ videoIdPrefix: 'v' });
    const result = await service(repository, provider).runUpload('pub-1', {
      workerId: 'worker-1',
    });
    assert.equal(result.status, 'processing');
    assert.equal(result.videoId, 'v-1');
    assert.equal(provider.insertCount, 1);
    assert.equal(repository.publications.get('pub-1')?.state, 'processing');
    assert.equal(repository.publications.get('pub-1')?.externalVideoId, 'v-1');
    assert.ok(
      repository.events.some((event) => event.eventType === 'upload_started'),
    );
    assert.ok(
      repository.events.some(
        (event) => event.eventType === 'upload_processing',
      ),
    );
  });

  it('moves to reconcile_required and never starts a second upload on retry', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication());
    const provider = new FakeVideoUploadProvider({ reconcileOnInsert: true });
    const upload = service(repository, provider);
    const first = await upload.runUpload('pub-1', { workerId: 'worker-1' });
    assert.equal(first.status, 'reconcile_required');
    assert.equal(provider.insertCount, 1);
    const retry = await upload.runUpload('pub-1', { workerId: 'worker-2' });
    assert.equal(retry.status, 'skipped');
    assert.equal(provider.insertCount, 1);
  });

  it('records a terminal failure when the platform refuses before start', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication());
    const provider = new FakeVideoUploadProvider({
      rejectInsert: 'YOUTUBE_FORBIDDEN',
    });
    const result = await service(repository, provider).runUpload('pub-1', {
      workerId: 'worker-1',
    });
    assert.equal(result.status, 'failed');
    assert.equal(provider.insertCount, 0);
    assert.equal(repository.publications.get('pub-1')?.state, 'failed');
  });

  it('stops the channel when authorization is required', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication());
    const provider = new FakeVideoUploadProvider();
    const result = await service(
      repository,
      provider,
      new StubSources(source()),
      new StubAccessTokens(
        new OAuthError('OAUTH_AUTHORIZATION_REQUIRED', 'acc-1'),
      ),
    ).runUpload('pub-1', { workerId: 'worker-1' });
    assert.equal(result.status, 'restricted');
    assert.equal(provider.insertCount, 0);
    assert.equal(
      repository.accountStatus.get('acc-1'),
      'authorization_required',
    );
  });

  it('rejects a source larger than the provider maximum before uploading', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication());
    const provider = new FakeVideoUploadProvider({ maxUploadBytes: 2 });
    const result = await service(
      repository,
      provider,
      new StubSources(source(new Uint8Array([1, 2, 3, 4]))),
    ).runUpload('pub-1', { workerId: 'worker-1' });
    assert.equal(result.status, 'failed');
    assert.equal(result.failureCode, 'YOUTUBE_BAD_REQUEST');
    assert.equal(provider.insertCount, 0);
  });

  it('observes processing status and marks the publication published', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication());
    const provider = new FakeVideoUploadProvider({ videoIdPrefix: 'v' });
    const upload = service(repository, provider);
    await upload.runUpload('pub-1', { workerId: 'worker-1' });
    provider.advanceProcessing('v-1', {
      uploadStatus: 'processed',
      processingStatus: 'succeeded',
    });
    const observed = await upload.observe('pub-1');
    assert.equal(observed.status, 'published');
    assert.equal(repository.publications.get('pub-1')?.state, 'published');
  });
});
