import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  MediaProbe,
  NormalizedMediaProbe,
} from '../../sources/media-probe.js';
import type { ArtifactWithLink } from '../../sources/work-artifacts.js';
import { DirectClipError, DirectClipService } from './direct-clip.js';

const validProbe: NormalizedMediaProbe = {
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationMs: 30_000,
  startTimeMs: 0,
  sizeBytes: 5_000_000,
  bitRate: 1_000_000,
  streams: [
    {
      index: 0,
      kind: 'video',
      codec: 'h264',
      startTimeMs: 0,
      durationMs: 30_000,
      width: 1080,
      height: 1920,
      frameRate: 30,
      averageFrameRate: 30,
      variableFrameRate: false,
      sampleAspectRatio: '1:1',
      displayAspectRatio: '9:16',
      rotationDegrees: 0,
      channels: null,
      sampleRate: null,
      attachedPicture: false,
    },
    {
      index: 1,
      kind: 'audio',
      codec: 'aac',
      startTimeMs: 0,
      durationMs: 30_000,
      width: null,
      height: null,
      frameRate: null,
      averageFrameRate: null,
      variableFrameRate: false,
      sampleAspectRatio: null,
      displayAspectRatio: null,
      rotationDegrees: null,
      channels: 2,
      sampleRate: 48_000,
      attachedPicture: false,
    },
  ],
};

const source: ArtifactWithLink = {
  artifact: {
    id: 'artifact-1',
    storageKey: 'artifacts/artifact-1',
    backend: 's3',
    versionId: 'v1',
    etag: 'etag',
    sizeBytes: 5_000_000,
    sha256: 'a'.repeat(64),
    kind: 'video',
    mediaType: 'video/mp4',
  },
  link: {
    id: 'link-1',
    workId: 'work-1',
    artifactId: 'artifact-1',
    role: 'clip',
    origin: 'upload',
    originRef: null,
    filename: 'ready.mp4',
    actorId: 'operator-1',
    metadata: {},
    createdAt: '2026-12-29T00:00:00.000Z',
  },
};

const version = {
  id: 'version-1',
  workId: 'work-1',
  clipId: 'clip-1',
  revision: 1,
  linkId: 'link-1',
  artifactId: 'artifact-1',
  sha256: source.artifact.sha256,
  sizeBytes: source.artifact.sizeBytes,
  filename: 'ready.mp4',
  actorId: 'operator-1',
  provenance: { kind: 'direct-pass-through' },
  reportId: 'report-1',
  quality: {
    passed: true,
    observed: {
      formatName: validProbe.formatName,
      durationMs: validProbe.durationMs,
      videoDurationMs: validProbe.durationMs,
      audioDurationMs: validProbe.durationMs,
      hasVideo: true,
      hasAudio: true,
      videoCodec: 'h264',
      audioCodec: 'aac',
      audioSilent: null,
    },
    findings: [],
  },
  snapshotVersion: 1,
  snapshot: {
    version: {
      id: 'version-1',
      workId: 'work-1',
      clipId: 'clip-1',
      revision: 1,
      linkId: 'link-1',
      artifactId: 'artifact-1',
      sha256: source.artifact.sha256,
      sizeBytes: source.artifact.sizeBytes,
      filename: 'ready.mp4',
      profile: 'youtube-shorts-pass-through-v1',
      actorId: 'operator-1',
      reportId: 'report-1',
      quality: {
        passed: true,
        observed: {
          formatName: null,
          durationMs: null,
          videoDurationMs: null,
          audioDurationMs: null,
          hasVideo: true,
          hasAudio: true,
          videoCodec: 'h264',
          audioCodec: 'aac',
          audioSilent: null,
        },
        findings: [],
      },
      createdAt: '2026-12-29T00:00:00.000Z',
    },
    provenance: { kind: 'direct-pass-through' },
    render: {},
    inputs: [],
    captions: null,
  },
  inputFingerprint: 'b'.repeat(64),
  producerStepId: null,
  createdAt: new Date('2026-12-29T00:00:00.000Z'),
  review: null,
};

describe('direct clip service', () => {
  it('registers the same accepted artifact and link without producing a file', async () => {
    let received: unknown;
    const service = new DirectClipService(
      { list: async () => [source] },
      {
        registerAccepted: async (input) => {
          received = input;
          return { version, reused: false };
        },
      },
      { probe: async () => validProbe } satisfies MediaProbe,
    );
    const result = await service.register({
      workId: 'work-1',
      actorId: 'operator-1',
      artifactId: 'artifact-1',
    });
    assert.equal(result.version.artifactId, source.artifact.id);
    assert.equal(result.compatibility.compatible, true);
    assert.equal(
      (received as { sha256: string }).sha256,
      source.artifact.sha256,
    );
  });

  it('returns profile findings and does not register an incompatible file', async () => {
    let called = false;
    const service = new DirectClipService(
      { list: async () => [source] },
      {
        registerAccepted: async () => {
          called = true;
          throw new Error('must not register');
        },
      },
      {
        probe: async () => ({
          ...validProbe,
          durationMs: 180_001,
        }),
      },
    );
    await assert.rejects(
      () =>
        service.register({
          workId: 'work-1',
          actorId: 'operator-1',
          artifactId: 'artifact-1',
        }),
      (error: unknown) =>
        error instanceof DirectClipError &&
        error.code === 'INCOMPATIBLE_SOURCE' &&
        error.alternatives.includes('vertical-pad-no-crop') &&
        error.findings.some((item) => item.code === 'DURATION_OUT_OF_RANGE'),
    );
    assert.equal(called, false);
  });
});
