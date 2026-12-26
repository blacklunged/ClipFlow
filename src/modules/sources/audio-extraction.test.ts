import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  LocalAcceptedObjects,
  type AcceptedObject,
  type ArtifactRegistry,
} from './accepted-object.js';
import {
  AudioExtractionError,
  AudioPreparationService,
  calculateAudioRange,
  selectAudioTrack,
  type AudioExtractionMedia,
  type AudioTrackDescriptor,
} from './audio-extraction.js';
import {
  MediaIntake,
  type MediaDescriptor,
  type MediaValidator,
} from './media-intake.js';
import type { NormalizedMediaProbe } from './media-probe.js';
import { RoleMediaValidator } from './media-validator.js';
import { stageObject } from './stage-object.js';
import {
  DuplicateWorkArtifactError,
  type ArtifactWithLink,
  type CreateWorkArtifact,
  type MediaOrigin,
  type WorkArtifactRepository,
} from './work-artifacts.js';

class MemoryRegistry implements ArtifactRegistry {
  readonly values = new Map<string, AcceptedObject>();

  async get(id: string): Promise<AcceptedObject | undefined> {
    return this.values.get(id);
  }

  async findByContent(
    sha256: string,
    sizeBytes: number,
  ): Promise<AcceptedObject | undefined> {
    return [...this.values.values()].find(
      (value) => value.sha256 === sha256 && value.sizeBytes === sizeBytes,
    );
  }

  async insert(value: AcceptedObject): Promise<void> {
    if (this.values.has(value.id)) throw new Error('duplicate');
    this.values.set(value.id, value);
  }
}

class MemoryLinks implements WorkArtifactRepository {
  readonly values = new Map<string, ArtifactWithLink>();

  constructor(private readonly registry: MemoryRegistry) {}

  seed(artifact: AcceptedObject, link: ArtifactWithLink['link']): void {
    this.registry.values.set(artifact.id, artifact);
    this.values.set(link.id, { artifact, link });
  }

  async findByOrigin(
    workId: string,
    origin: MediaOrigin,
    originRef: string,
  ): Promise<ArtifactWithLink | undefined> {
    return [...this.values.values()].find(
      (value) =>
        value.link.workId === workId &&
        value.link.origin === origin &&
        value.link.originRef === originRef,
    );
  }

  async create(input: CreateWorkArtifact): Promise<ArtifactWithLink> {
    if (input.originRef) {
      const duplicate = await this.findByOrigin(
        input.workId,
        input.origin,
        input.originRef,
      );
      if (duplicate) throw new DuplicateWorkArtifactError();
    }
    const artifact = this.registry.values.get(input.artifactId);
    if (!artifact) throw new Error('artifact missing');
    const value: ArtifactWithLink = {
      artifact,
      link: {
        id: input.id,
        workId: input.workId,
        artifactId: input.artifactId,
        role: input.role,
        origin: input.origin,
        originRef: input.originRef,
        filename: input.filename,
        actorId: input.actorId,
        metadata: input.metadata,
        createdAt: '2026-12-26T00:00:00Z',
      },
    };
    this.values.set(value.link.id, value);
    return value;
  }

  async list(workId: string, actorId: string): Promise<ArtifactWithLink[]> {
    return [...this.values.values()].filter(
      (value) => value.link.workId === workId && value.link.actorId === actorId,
    );
  }

  async get(
    workId: string,
    linkId: string,
    actorId: string,
  ): Promise<ArtifactWithLink | undefined> {
    const value = this.values.get(linkId);
    return value?.link.workId === workId && value.link.actorId === actorId
      ? value
      : undefined;
  }
}

const tracks: AudioTrackDescriptor[] = [
  {
    trackIndex: 0,
    streamIndex: 1,
    codec: 'aac',
    language: 'rus',
    channels: 2,
    sampleRate: 48_000,
  },
  {
    trackIndex: 1,
    streamIndex: 3,
    codec: 'aac',
    language: 'eng',
    channels: 2,
    sampleRate: 48_000,
  },
];

function fakeMedia(
  extractCalls: { count: number },
  durationMs = 10_000,
): AudioExtractionMedia {
  return {
    preparation: {
      mode: 'extract',
      profile: 'test-wav',
      version: 'test-v1',
      format: 'wav',
      codec: 'pcm_s16le',
      sampleRateHz: 16_000,
      channels: 1,
    },
    inspectSource: async () => ({
      durationMs,
      startTimeMs: 0,
      tracks,
    }),
    extract: async (request) => {
      extractCalls.count += 1;
      const directory = await mkdtemp(join(tmpdir(), 'clipflow-audio-unit-'));
      const filePath = join(directory, 'audio.wav');
      await writeFile(filePath, Buffer.from('fake audio output'));
      return {
        filePath,
        mediaType: 'audio/wav',
        durationMs: request.endMs - request.startMs,
        cleanup: async () => {
          await rm(directory, { recursive: true, force: true });
        },
      };
    },
  };
}

const audioValidator: MediaValidator = {
  async validate(): Promise<MediaDescriptor> {
    return {
      kind: 'audio',
      mediaType: 'audio/wav',
      metadata: { probeVersion: 1 },
    };
  },
};

function audioOnlyProbe(): NormalizedMediaProbe {
  return {
    formatName: 'wav',
    durationMs: 4_000,
    startTimeMs: 0,
    sizeBytes: 128_000,
    bitRate: 256_000,
    streams: [
      {
        index: 0,
        kind: 'audio',
        codec: 'pcm_s16le',
        startTimeMs: 0,
        durationMs: 4_000,
        width: null,
        height: null,
        frameRate: null,
        averageFrameRate: null,
        variableFrameRate: false,
        sampleAspectRatio: null,
        displayAspectRatio: null,
        rotationDegrees: null,
        channels: 1,
        sampleRate: 16_000,
        attachedPicture: false,
      },
    ],
  };
}

describe('audio range and track selection', () => {
  it('calculates half-open boundaries, padding and source offset', () => {
    const middle = calculateAudioRange({
      startMs: 1_000,
      endMs: 3_000,
      paddingMs: 500,
      sourceDurationMs: 10_000,
    });
    assert.deepEqual(middle.requested, { startMs: 1_000, endMs: 3_000 });
    assert.deepEqual(middle.actual, { startMs: 500, endMs: 3_500 });
    assert.equal(middle.paddingMs, 500);
    assert.equal(middle.offsetMs, 500);
    assert.equal(middle.durationMs, 3_000);

    const clipped = calculateAudioRange({
      startMs: 9_000,
      endMs: 10_500,
      paddingMs: 500,
      sourceDurationMs: 10_000,
    });
    assert.deepEqual(clipped.actual, { startMs: 8_500, endMs: 10_000 });
    assert.equal(clipped.offsetMs, 8_500);
    assert.equal(clipped.durationMs, 1_500);
  });

  it('rejects invalid and empty ranges explicitly', () => {
    assert.throws(
      () =>
        calculateAudioRange({
          startMs: 1_000,
          endMs: 1_000,
          sourceDurationMs: 10_000,
        }),
      (error: unknown) =>
        error instanceof AudioExtractionError && error.code === 'INVALID_RANGE',
    );
    assert.throws(
      () =>
        calculateAudioRange({
          startMs: -1,
          endMs: 1_000,
          sourceDurationMs: 10_000,
        }),
      (error: unknown) =>
        error instanceof AudioExtractionError && error.code === 'INVALID_RANGE',
    );
    assert.throws(
      () =>
        calculateAudioRange({
          startMs: 0,
          endMs: 1_000,
          paddingMs: -1,
          sourceDurationMs: 10_000,
        }),
      (error: unknown) =>
        error instanceof AudioExtractionError && error.code === 'INVALID_RANGE',
    );
    assert.throws(
      () =>
        calculateAudioRange({
          startMs: 10_000,
          endMs: 11_000,
          paddingMs: 500,
          sourceDurationMs: 10_000,
        }),
      (error: unknown) =>
        error instanceof AudioExtractionError &&
        error.code === 'AUDIO_RANGE_EMPTY',
    );
  });

  it('selects tracks by audio ordinal or absolute stream index', () => {
    assert.equal(selectAudioTrack(tracks, { trackIndex: 1 }).language, 'eng');
    assert.equal(selectAudioTrack(tracks, { streamIndex: 1 }).language, 'rus');
    assert.equal(selectAudioTrack(tracks).language, 'rus');
    assert.throws(
      () => selectAudioTrack(tracks, { streamIndex: 2 }),
      (error: unknown) =>
        error instanceof AudioExtractionError &&
        error.code === 'AUDIO_TRACK_NOT_FOUND',
    );
    assert.throws(
      () => selectAudioTrack(tracks, { trackIndex: 0, streamIndex: 1 }),
      (error: unknown) =>
        error instanceof AudioExtractionError &&
        error.code === 'INVALID_TRACK_SELECTION',
    );
  });
});

describe('audio preparation service', () => {
  it('extracts selected audio with metadata and reuses a stable origin ref', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-audio-service-'));
    try {
      const registry = new MemoryRegistry();
      const links = new MemoryLinks(registry);
      const sourceArtifact: AcceptedObject = {
        id: 'source-video',
        storageKey: join(root, 'source.mp4'),
        sizeBytes: 100,
        sha256: 'a'.repeat(64),
        kind: 'video',
        mediaType: 'video/mp4',
      };
      links.seed(sourceArtifact, {
        id: 'source-link',
        workId: 'work-1',
        artifactId: sourceArtifact.id,
        role: 'video',
        origin: 'upload',
        originRef: 'source-upload',
        filename: 'source.mp4',
        actorId: 'operator-1',
        metadata: {},
        createdAt: '2026-12-26T00:00:00Z',
      });
      const objects = new LocalAcceptedObjects(join(root, 'objects'), registry);
      let sequence = 0;
      const intake = new MediaIntake(audioValidator, objects, links, () => {
        sequence += 1;
        return `link-${sequence}`;
      });
      const extractCalls = { count: 0 };
      const service = new AudioPreparationService({
        links,
        intake,
        media: fakeMedia(extractCalls),
        stagingDirectory: join(root, 'staging'),
      });

      const input = {
        workId: 'work-1',
        actorId: 'operator-1',
        sourceArtifactId: sourceArtifact.id,
        track: { trackIndex: 1 },
        startMs: 1_000,
        endMs: 3_000,
        paddingMs: 500,
      } as const;
      const first = await service.prepare(input);
      assert.equal(first.reused, false);
      assert.equal(first.link.role, 'audio');
      assert.equal(first.link.origin, 'extractedAudio');
      assert.equal(first.link.originRef?.startsWith('extracted-audio:'), true);
      assert.equal(first.language, 'eng');
      assert.equal(first.track.streamIndex, 3);
      assert.deepEqual(first.requestedRange, { startMs: 1_000, endMs: 3_000 });
      assert.deepEqual(first.actualRange, { startMs: 500, endMs: 3_500 });
      assert.equal(first.paddingMs, 500);
      assert.equal(first.offsetMs, 500);
      assert.equal(first.durationMs, 3_000);
      assert.equal(first.metadata.sourceArtifactId, sourceArtifact.id);
      assert.equal(first.metadata.sourceSha256, sourceArtifact.sha256);
      assert.equal(first.metadata.offsetMs, 500);
      assert.equal(extractCalls.count, 1);

      const repeated = await service.prepare(input);
      assert.equal(repeated.reused, true);
      assert.equal(repeated.artifact.id, first.artifact.id);
      assert.equal(repeated.link.id, first.link.id);
      assert.equal(extractCalls.count, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('accepts an audio-only source and preserves an explicit offset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-audio-standalone-'));
    try {
      const registry = new MemoryRegistry();
      const links = new MemoryLinks(registry);
      const objects = new LocalAcceptedObjects(join(root, 'objects'), registry);
      const validator = new RoleMediaValidator(
        { probe: async () => audioOnlyProbe() },
        { decode: async () => undefined },
      );
      const intake = new MediaIntake(validator, objects, links, () => 'link-1');
      const service = new AudioPreparationService({
        links,
        intake,
        media: fakeMedia({ count: 0 }, 4_000),
        stagingDirectory: join(root, 'staging'),
      });
      const bytes = Buffer.from('audio-only fixture');
      const staged = await stageObject(
        (async function* () {
          yield bytes;
        })(),
        join(root, 'staging'),
      );
      const accepted = await service.acceptStandalone({
        workId: 'work-1',
        actorId: 'operator-1',
        origin: 'upload',
        originRef: 'standalone-1',
        filename: 'voice.wav',
        staged,
        offsetMs: 1_234,
      });
      assert.equal(accepted.link.role, 'audio');
      assert.equal(accepted.artifact.kind, 'audio');
      assert.equal(accepted.link.metadata.offsetMs, 1_234);
      assert.ok(accepted.link.metadata.preparation);

      const invalidStaged = await stageObject(
        (async function* () {
          yield Buffer.from('invalid offset fixture');
        })(),
        join(root, 'staging'),
      );
      await assert.rejects(
        () =>
          service.acceptStandalone({
            workId: 'work-1',
            actorId: 'operator-1',
            origin: 'upload',
            originRef: 'standalone-invalid-offset',
            filename: 'invalid.wav',
            staged: invalidStaged,
            offsetMs: -1,
          }),
        (error: unknown) =>
          error instanceof AudioExtractionError &&
          error.code === 'INVALID_OFFSET',
      );

      const audioArtifact: AcceptedObject = {
        id: 'audio-standalone',
        storageKey: join(root, 'voice.wav'),
        sizeBytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        kind: 'audio',
        mediaType: 'audio/wav',
      };
      links.seed(audioArtifact, {
        id: 'audio-link',
        workId: 'work-1',
        artifactId: audioArtifact.id,
        role: 'audio',
        origin: 'upload',
        originRef: 'audio-link',
        filename: 'voice.wav',
        actorId: 'operator-1',
        metadata: {},
        createdAt: '2026-12-26T00:00:00Z',
      });
      const prepared = await service.prepare({
        workId: 'work-1',
        actorId: 'operator-1',
        sourceArtifactId: audioArtifact.id,
        offsetMs: 4_321,
      });
      assert.equal(prepared.reused, true);
      assert.equal(prepared.offsetMs, 4_321);
      assert.equal(prepared.metadata.offsetMs, 4_321);
      assert.equal(prepared.requestedRange, null);
      assert.equal(prepared.actualRange, null);
      assert.equal(prepared.durationMs, 4_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
