import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeVideoUploadProvider } from './fake-video-upload-provider.js';
import type { Publication, PublicationAttempt } from './model.js';
import { OAuthError, type SocialAccountStatus } from './oauth.js';
import type {
  ClipUploadSourceResolver,
  LoadedPublication,
  PublicationAttemptFinishedInput,
  PublicationEventInput,
  PublicationReconciliationRepository,
  PublicationUploadSession,
} from './publication-upload-repository.js';
import { PublicationReconciliationService } from './reconciliation-service.js';
import type { UploadAccessTokenProvider } from './upload-service.js';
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
    state: 'reconcile_required',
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

class InMemoryRepository implements PublicationReconciliationRepository {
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
    return [...this.attempts.values()]
      .filter((attempt) => attempt.publicationId === publicationId)
      .sort((a, b) => a.attemptNo - b.attemptNo);
  }

  async savePublication(value: Publication): Promise<void> {
    this.publications.set(value.id, value);
  }

  async saveAttemptStarted(): Promise<void> {
    throw new Error('not used');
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

  async listScheduledPublicationIdsByAccount(
    accountId: string,
  ): Promise<readonly string[]> {
    return [...this.publications.values()]
      .filter(
        (value) => value.accountId === accountId && value.state === 'scheduled',
      )
      .map((value) => value.id);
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
  accessTokens: UploadAccessTokenProvider = new StubAccessTokens(),
): PublicationReconciliationService {
  let counter = 0;
  return new PublicationReconciliationService({
    repository,
    provider,
    sources: new StubSources(source()),
    accessTokens,
    now: () => new Date('2026-12-29T09:00:00.000Z'),
    newId: () => `id-${++counter}`,
  });
}

function seedReconcileAttempt(
  repository: InMemoryRepository,
  attemptId = 'attempt-1',
): string {
  repository.attempts.set(attemptId, {
    id: attemptId,
    publicationId: 'pub-1',
    attemptNo: 1,
    state: 'reconcile_required',
    externalVideoId: null,
    finishedAtUtc: '2026-12-29T08:00:00.000Z',
  });
  return attemptId;
}

describe('PublicationReconciliationService', () => {
  it('resumes the stored session and links the external id without a new insert', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication());
    const attemptId = seedReconcileAttempt(repository);
    repository.sessions.set(attemptId, {
      sessionUri: 'https://upload.example/session-secret',
      bytesUploaded: 2048,
    });
    const provider = new FakeVideoUploadProvider({ videoIdPrefix: 'v' });
    const result = await service(repository, provider).resolveUnknownOutcome({
      publicationId: 'pub-1',
      workerId: 'worker-1',
    });
    assert.equal(result.status, 'processing');
    assert.equal(result.videoId, 'v-1');
    assert.equal(provider.insertCount, 1);
    assert.equal(provider.inserts[0]?.resumed, true);
    assert.equal(repository.publications.get('pub-1')?.state, 'processing');
    assert.equal(repository.publications.get('pub-1')?.externalVideoId, 'v-1');
    assert.equal(repository.sessions.has(attemptId), false);
    assert.ok(
      repository.events.some(
        (event) => event.eventType === 'reconciliation_resumed',
      ),
    );
  });

  it('stays reconcile_required and never inserts when no session is stored', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication());
    seedReconcileAttempt(repository);
    const provider = new FakeVideoUploadProvider();
    const result = await service(repository, provider).resolveUnknownOutcome({
      publicationId: 'pub-1',
      workerId: 'worker-1',
    });
    assert.equal(result.status, 'reconcile_required');
    assert.equal(provider.insertCount, 0);
    assert.equal(
      repository.publications.get('pub-1')?.state,
      'reconcile_required',
    );
    assert.ok(
      repository.events.some(
        (event) =>
          event.eventType === 'reconciliation_unresolved' &&
          event.payload.reason === 'NO_SESSION',
      ),
    );
  });

  it('stops the channel and restricts the row when authorization expired', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication());
    const attemptId = seedReconcileAttempt(repository);
    repository.sessions.set(attemptId, {
      sessionUri: 'https://upload.example/session-secret',
      bytesUploaded: 2048,
    });
    const provider = new FakeVideoUploadProvider();
    const result = await service(
      repository,
      provider,
      new StubAccessTokens(
        new OAuthError('OAUTH_AUTHORIZATION_REQUIRED', 'acc-1'),
      ),
    ).resolveUnknownOutcome({ publicationId: 'pub-1', workerId: 'worker-1' });
    assert.equal(result.status, 'restricted');
    assert.equal(provider.insertCount, 0);
    assert.equal(repository.publications.get('pub-1')?.state, 'restricted');
    assert.equal(
      repository.accountStatus.get('acc-1'),
      'authorization_required',
    );
    assert.ok(
      repository.events.some(
        (event) => event.eventType === 'platform_authorization_expired',
      ),
    );
  });

  it('re-links a known external id and is idempotent', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication());
    const provider = new FakeVideoUploadProvider();
    const reconciler = service(repository, provider);
    const linked = await reconciler.linkKnownVideo({
      publicationId: 'pub-1',
      videoId: 'known-video-7',
      actorId: 'operator-1',
      reason: 'found in channel list',
    });
    assert.equal(linked.status, 'processing');
    assert.equal(
      repository.publications.get('pub-1')?.externalVideoId,
      'known-video-7',
    );
    assert.equal(provider.insertCount, 0);
    assert.ok(
      repository.events.some(
        (event) => event.eventType === 'reconciliation_confirmed',
      ),
    );
    const again = await reconciler.linkKnownVideo({
      publicationId: 'pub-1',
      videoId: 'known-video-7',
      actorId: 'operator-1',
      reason: 'found in channel list',
    });
    assert.equal(again.status, 'skipped');
  });

  it('stops the scheduled queue of a channel and records one event per row', async () => {
    const repository = new InMemoryRepository();
    repository.seed(publication({ id: 'pub-1', state: 'scheduled' }));
    repository.seed(publication({ id: 'pub-2', state: 'scheduled' }));
    repository.seed(publication({ id: 'pub-3', state: 'published' }));
    const provider = new FakeVideoUploadProvider();
    const stopped = await service(repository, provider).stopChannel({
      accountId: 'acc-1',
      actorId: 'operator-1',
      reason: 'community standards strike',
      status: 'restricted',
    });
    assert.equal(stopped.stopped, 2);
    assert.equal(repository.publications.get('pub-1')?.state, 'restricted');
    assert.equal(repository.publications.get('pub-2')?.state, 'restricted');
    assert.equal(repository.publications.get('pub-3')?.state, 'published');
    assert.equal(repository.accountStatus.get('acc-1'), 'restricted');
    assert.equal(
      repository.events.filter((event) => event.eventType === 'channel_stopped')
        .length,
      2,
    );
  });
});
