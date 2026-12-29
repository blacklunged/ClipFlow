import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeVideoUploadProvider } from './fake-video-upload-provider.js';
import {
  classifyVideoStatus,
  validateVideoUploadMetadata,
  VideoUploadError,
  type VideoStatusSnapshot,
  type VideoUploadMetadata,
  type VideoUploadSource,
} from './video-upload-provider.js';

function metadata(
  overrides: Partial<VideoUploadMetadata> = {},
): VideoUploadMetadata {
  return {
    title: 'Pilot clip',
    description: 'Approved test version',
    tags: ['pilot', 'shorts'],
    categoryId: null,
    defaultLanguage: 'ru',
    defaultAudioLanguage: null,
    privacyStatus: 'private',
    publishAtUtc: null,
    selfDeclaredMadeForKids: false,
    containsSyntheticMedia: false,
    notifySubscribers: true,
    ...overrides,
  };
}

function source(bytes: Uint8Array, mediaType = 'video/mp4'): VideoUploadSource {
  return {
    sizeBytes: bytes.byteLength,
    mediaType,
    async *open() {
      yield bytes;
    },
  };
}

function snapshot(
  overrides: Partial<VideoStatusSnapshot> = {},
): VideoStatusSnapshot {
  return {
    videoId: 'v1',
    uploadStatus: 'uploaded',
    failureReason: null,
    rejectionReason: null,
    processingStatus: 'processing',
    processingFailureReason: null,
    processingProgress: null,
    privacyStatus: 'private',
    ...overrides,
  };
}

describe('video upload metadata validation', () => {
  it('accepts well-formed metadata', () => {
    assert.equal(validateVideoUploadMetadata(metadata()).title, 'Pilot clip');
  });

  it('rejects control characters, empty and oversized titles', () => {
    for (const title of ['', 'a'.repeat(101), 'bad\u0007title']) {
      assert.throws(
        () => validateVideoUploadMetadata(metadata({ title })),
        (error: unknown) =>
          error instanceof VideoUploadError &&
          error.code === 'YOUTUBE_BAD_REQUEST',
      );
    }
  });

  it('rejects invalid publish time and privacy status', () => {
    assert.throws(
      () =>
        validateVideoUploadMetadata(metadata({ publishAtUtc: '2026-01-01' })),
      (error: unknown) =>
        error instanceof VideoUploadError &&
        error.code === 'YOUTUBE_BAD_REQUEST',
    );
  });
});

describe('classifyVideoStatus', () => {
  it('maps terminal platform outcomes onto ClipFlow states', () => {
    assert.equal(classifyVideoStatus(snapshot()), 'processing');
    assert.equal(
      classifyVideoStatus(
        snapshot({ uploadStatus: 'processed', processingStatus: 'succeeded' }),
      ),
      'published',
    );
    assert.equal(
      classifyVideoStatus(snapshot({ uploadStatus: 'failed' })),
      'failed',
    );
    assert.equal(
      classifyVideoStatus(snapshot({ uploadStatus: 'rejected' })),
      'restricted',
    );
    assert.equal(
      classifyVideoStatus(snapshot({ processingStatus: 'terminated' })),
      'restricted',
    );
  });
});

describe('fake video upload provider', () => {
  it('records a single insert and exposes processing status', async () => {
    const provider = new FakeVideoUploadProvider({ videoIdPrefix: 'v' });
    const outcome = await provider.insertVideo({
      accessToken: 'token',
      metadata: metadata(),
      source: source(new Uint8Array([1, 2, 3, 4])),
    });
    assert.equal(outcome.kind, 'inserted');
    if (outcome.kind !== 'inserted') return;
    assert.equal(provider.insertCount, 1);
    assert.equal(provider.inserts[0]?.sizeBytes, 4);
    const status = await provider.getVideoStatus({
      accessToken: 'token',
      videoId: outcome.videoId,
    });
    assert.equal(status?.processingStatus, 'processing');
    provider.advanceProcessing(outcome.videoId, {
      uploadStatus: 'processed',
      processingStatus: 'succeeded',
    });
    const published = await provider.getVideoStatus({
      accessToken: 'token',
      videoId: outcome.videoId,
    });
    assert.equal(
      classifyVideoStatus(published as VideoStatusSnapshot),
      'published',
    );
  });

  it('refuses before start without recording an upload', async () => {
    const provider = new FakeVideoUploadProvider({
      rejectInsert: 'YOUTUBE_FORBIDDEN',
    });
    await assert.rejects(
      provider.insertVideo({
        accessToken: 'token',
        metadata: metadata(),
        source: source(new Uint8Array([1])),
      }),
      (error: unknown) =>
        error instanceof VideoUploadError && error.code === 'YOUTUBE_FORBIDDEN',
    );
    assert.equal(provider.insertCount, 0);
  });

  it('reports reconcile_required when the response is lost', async () => {
    const provider = new FakeVideoUploadProvider({ reconcileOnInsert: true });
    const outcome = await provider.insertVideo({
      accessToken: 'token',
      metadata: metadata(),
      source: source(new Uint8Array([1, 2, 3])),
    });
    assert.equal(outcome.kind, 'reconcile_required');
    assert.equal(provider.insertCount, 1);
  });

  it('rejects uploads beyond the configured maximum', async () => {
    const provider = new FakeVideoUploadProvider({ maxUploadBytes: 2 });
    await assert.rejects(
      provider.insertVideo({
        accessToken: 'token',
        metadata: metadata(),
        source: source(new Uint8Array([1, 2, 3])),
      }),
      (error: unknown) =>
        error instanceof VideoUploadError &&
        error.code === 'YOUTUBE_BAD_REQUEST',
    );
    assert.equal(provider.insertCount, 0);
  });
});
