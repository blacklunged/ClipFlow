import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildClipReviewSnapshot,
  type ClipVersion,
  LibraryError,
  parseClipReviewInput,
  parseClipVersionQuery,
} from './library.js';

const quality = {
  passed: true,
  observed: {
    formatName: 'mp4',
    durationMs: 1000,
    videoDurationMs: 1000,
    audioDurationMs: 1000,
    hasVideo: true,
    hasAudio: true,
    videoCodec: 'h264',
    audioCodec: 'aac',
    audioSilent: false,
  },
  findings: [],
};

const version: ClipVersion = {
  id: 'version-1',
  workId: 'work-1',
  clipId: 'clip-1',
  revision: 2,
  linkId: 'link-1',
  artifactId: 'artifact-1',
  sha256: 'a'.repeat(64),
  sizeBytes: 1024,
  filename: 'clip.mp4',
  actorId: 'operator-1',
  provenance: {
    kind: 'external',
    author: 'Author',
    source: 'Editor',
    changes: null,
    storageKey: '/private/source.mp4',
  },
  reportId: 'report-1',
  quality,
  snapshotVersion: 1,
  snapshot: {
    version: {
      id: 'version-1',
      workId: 'work-1',
      clipId: 'clip-1',
      revision: 2,
      linkId: 'link-1',
      artifactId: 'artifact-1',
      sha256: 'a'.repeat(64),
      sizeBytes: 1024,
      filename: 'clip.mp4',
      profile: null,
      actorId: 'operator-1',
      reportId: 'report-1',
      quality,
      createdAt: '2026-12-27T10:00:00.000Z',
    },
    provenance: {
      kind: 'external',
      author: 'Author',
      source: 'Editor',
      changes: null,
    },
    render: {},
    inputs: [],
    captions: null,
  },
  inputFingerprint: 'f'.repeat(64),
  producerStepId: null,
  createdAt: new Date('2026-12-27T10:00:00.000Z'),
  review: null,
};

function invalidReview(value: unknown): boolean {
  return (
    value instanceof LibraryError &&
    (value.code === 'INVALID_REVIEW' || value.code === 'INVALID_QUERY')
  );
}

test('review input validates decisions and preserves rejected reason exactly', () => {
  const previewId = '123e4567-e89b-42d3-a456-426614174000';
  assert.deepEqual(
    parseClipReviewInput({
      decision: 'rejected',
      reason: '  Нужна правка: титр обрезан  ',
      previewId: previewId.toUpperCase(),
    }),
    {
      decision: 'rejected',
      reason: '  Нужна правка: титр обрезан  ',
      previewId,
    },
  );
  assert.deepEqual(parseClipReviewInput({ decision: 'approved' }), {
    decision: 'approved',
    reason: null,
    previewId: null,
  });
  for (const input of [
    { decision: 'rejected' },
    { decision: 'rejected', reason: '   ' },
    { decision: 'rejected', reason: 'bad\nreason' },
    { decision: 'approved', reason: '\u007f' },
    { decision: 'approved', reason: 'x'.repeat(2001) },
    { decision: 'approved', previewId: 'not-a-uuid' },
    { decision: 'approved', extra: true },
    { decision: 'maybe' },
  ])
    assert.throws(() => parseClipReviewInput(input), invalidReview);
});

test('review snapshot keeps exact captions and removes paths and secrets', () => {
  const snapshot = buildClipReviewSnapshot(version, {
    sourceArtifactId: version.artifactId,
    startMs: 0,
    endMs: 1000,
    profile: 'vertical-1080-v1',
    captions: { transcriptId: 'transcript-1', revision: 3 },
    editSpec: {
      inputFiles: [
        {
          id: 'artifact-1',
          sha256: version.sha256,
          sizeBytes: version.sizeBytes,
          storageKey: '/private/render.mp4',
          apiKey: 'render-secret',
        },
      ],
      arbitraryMetadata: 'must-not-leak',
      inputPath: '/private/input.mp4',
    },
    storageKey: '/private/video.mp4',
    token: 'session-secret',
    sourceUrl: 'https://example.invalid/file.mp4?secret=value',
  });

  assert.deepEqual(snapshot.version, {
    id: version.id,
    workId: version.workId,
    clipId: version.clipId,
    revision: version.revision,
    linkId: version.linkId,
    artifactId: version.artifactId,
    sha256: version.sha256,
    sizeBytes: version.sizeBytes,
    filename: version.filename,
    profile: 'vertical-1080-v1',
    actorId: version.actorId,
    reportId: version.reportId,
    quality,
    createdAt: '2026-12-27T10:00:00.000Z',
  });
  assert.deepEqual(snapshot.provenance, {
    kind: 'external',
    author: 'Author',
    source: 'Editor',
    changes: null,
  });
  assert.deepEqual(snapshot.render, {
    sourceArtifactId: version.artifactId,
    startMs: 0,
    endMs: 1000,
    profile: 'vertical-1080-v1',
    editSpec: {
      inputFiles: [
        {
          id: 'artifact-1',
          sha256: version.sha256,
          sizeBytes: version.sizeBytes,
        },
      ],
    },
  });
  assert.deepEqual(snapshot.inputs, [
    {
      artifactId: version.artifactId,
      sha256: version.sha256,
      sizeBytes: version.sizeBytes,
    },
  ]);
  assert.deepEqual(snapshot.captions, {
    transcriptId: 'transcript-1',
    revision: 3,
  });
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes('/private'), false);
  assert.equal(serialized.includes('render-secret'), false);
  assert.equal(serialized.includes('session-secret'), false);
  assert.equal(serialized.includes('storageKey'), false);
  assert.equal(serialized.includes('arbitraryMetadata'), false);
  assert.equal(serialized.includes('inputPath'), false);
});

test('version search query is bounded and case-preserving', () => {
  assert.equal(parseClipVersionQuery(undefined), null);
  assert.equal(parseClipVersionQuery('   '), null);
  assert.equal(parseClipVersionQuery('  Clip.MP4  '), 'Clip.MP4');
  assert.equal(parseClipVersionQuery('%_\\'), '%_\\');
  for (const value of ['bad\nquery', 'x'.repeat(201), ['one', 'two']])
    assert.throws(() => parseClipVersionQuery(value), invalidReview);
});
