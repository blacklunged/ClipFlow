import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AudioExtractionError,
  AudioPreparationService,
} from '../../modules/sources/audio-extraction.js';
import {
  LocalAcceptedObjects,
  type AcceptedObject,
  type ArtifactRegistry,
} from '../../modules/sources/accepted-object.js';
import { MediaIntake } from '../../modules/sources/media-intake.js';
import type {
  MediaProbe,
  NormalizedMediaProbe,
} from '../../modules/sources/media-probe.js';
import { RoleMediaValidator } from '../../modules/sources/media-validator.js';
import {
  DuplicateWorkArtifactError,
  type ArtifactWithLink,
  type CreateWorkArtifact,
  type MediaOrigin,
  type WorkArtifactRepository,
} from '../../modules/sources/work-artifacts.js';
import type { BoundedProcessResult } from '../process/bounded-process.js';
import {
  FfmpegAudioExtractor,
  type AudioLanguageProbe,
  type FfmpegRunner,
} from './ffmpeg-audio-extractor.js';
import { FfmpegExecutionError } from './ffmpeg-executor.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';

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

function stream(
  index: number,
  kind: 'audio' | 'video',
  durationMs: number,
): NormalizedMediaProbe['streams'][number] {
  return {
    index,
    kind,
    codec: kind === 'audio' ? 'aac' : 'h264',
    startTimeMs: 0,
    durationMs,
    width: kind === 'video' ? 64 : null,
    height: kind === 'video' ? 64 : null,
    frameRate: kind === 'video' ? 10 : null,
    averageFrameRate: kind === 'video' ? 10 : null,
    variableFrameRate: false,
    sampleAspectRatio: kind === 'video' ? '1:1' : null,
    displayAspectRatio: kind === 'video' ? '1:1' : null,
    rotationDegrees: kind === 'video' ? 0 : null,
    channels: kind === 'audio' ? 2 : null,
    sampleRate: kind === 'audio' ? 48_000 : null,
    attachedPicture: false,
  };
}

function sourceProbe(): NormalizedMediaProbe {
  return {
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationMs: 5_000,
    startTimeMs: 0,
    sizeBytes: 100_000,
    bitRate: 160_000,
    streams: [
      stream(0, 'video', 5_000),
      stream(1, 'audio', 5_000),
      stream(3, 'audio', 5_000),
    ],
  };
}

function outputProbe(durationMs = 2_000): NormalizedMediaProbe {
  return {
    formatName: 'wav',
    durationMs,
    startTimeMs: 0,
    sizeBytes: 64_000,
    bitRate: 256_000,
    streams: [stream(0, 'audio', durationMs)],
  };
}

test('builds bounded FFmpeg arguments and cleans temporary audio output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-audio-adapter-'));
  try {
    const sourcePath = join(root, 'source.mp4');
    await writeFile(sourcePath, 'fixture');
    const calls: Array<{
      args: readonly string[];
      options: Parameters<FfmpegRunner['run']>[1];
    }> = [];
    const probe: MediaProbe = {
      probe: async (filePath) =>
        filePath.endsWith('audio.wav') ? outputProbe() : sourceProbe(),
    };
    const languageProbe: AudioLanguageProbe = {
      probe: async () =>
        new Map([
          [1, 'rus'],
          [3, 'eng'],
        ]),
    };
    const executor: FfmpegRunner = {
      run: async (args, options) => {
        calls.push({ args, options });
        const outputPath = args.at(-1);
        if (!outputPath) throw new Error('output path missing');
        await writeFile(outputPath, Buffer.alloc(64, 1));
        return {
          code: 0,
          signal: null,
          stdout: Buffer.alloc(0),
          stderr: '',
        } satisfies BoundedProcessResult;
      },
    };
    const extractor = new FfmpegAudioExtractor({
      probe,
      executor,
      languageProbe,
      tempDirectory: root,
    });

    const inspection = await extractor.inspectSource(sourcePath);
    assert.deepEqual(
      inspection.tracks.map((track) => [
        track.trackIndex,
        track.streamIndex,
        track.language,
      ]),
      [
        [0, 1, 'rus'],
        [1, 3, 'eng'],
      ],
    );

    const extracted = await extractor.extract({
      sourcePath,
      sourceStartTimeMs: 0,
      streamIndex: 3,
      startMs: 500,
      endMs: 2_500,
    });
    assert.equal(extracted.mediaType, 'audio/wav');
    assert.equal(extracted.durationMs, 2_000);
    assert.equal(calls.length, 1);
    const args = calls[0]?.args ?? [];
    assert.ok(args.includes('-ss'));
    assert.equal(args[args.indexOf('-ss') + 1], '0.500000');
    assert.equal(args[args.indexOf('-map') + 1], '0:3');
    assert.ok(args.includes('-vn'));
    assert.equal(args[args.indexOf('-t') + 1], '2.000000');
    assert.equal(args[args.indexOf('-c:a') + 1], 'pcm_s16le');
    assert.equal(args[args.indexOf('-ar') + 1], '16000');
    assert.equal(args[args.indexOf('-ac') + 1], '1');
    assert.equal(args[args.indexOf('-f') + 1], 'wav');
    assert.equal(calls[0]?.options?.timeoutMs, 120_000);
    assert.equal(calls[0]?.options?.resourcePath, sourcePath);
    await stat(extracted.filePath);
    await extracted.cleanup();
    await assert.rejects(() => stat(extracted.filePath), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('maps aborted extraction and removes temporary output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-audio-abort-'));
  try {
    const sourcePath = join(root, 'source.mp4');
    await writeFile(sourcePath, 'fixture');
    const extractor = new FfmpegAudioExtractor({
      probe: { probe: async () => sourceProbe() },
      executor: {
        run: async () => {
          throw new FfmpegExecutionError('ABORTED');
        },
      },
      languageProbe: { probe: async () => new Map() },
      tempDirectory: root,
    });
    await assert.rejects(
      () =>
        extractor.extract({
          sourcePath,
          sourceStartTimeMs: 0,
          streamIndex: 1,
          startMs: 0,
          endMs: 1_000,
        }),
      (error: unknown) =>
        error instanceof AudioExtractionError && error.code === 'ABORTED',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function run(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

function runBuffer(command: string, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
  });
}

function frequencyHz(bytes: Buffer, sampleRateHz = 16_000): number {
  let crossings = 0;
  let previous = 0;
  for (let offset = 0; offset + 1 < bytes.byteLength; offset += 2) {
    const sample = bytes.readInt16LE(offset);
    if (sample === 0) continue;
    if (previous !== 0 && Math.sign(sample) !== Math.sign(previous))
      crossings += 1;
    previous = sample;
  }
  const durationSeconds = bytes.byteLength / 2 / sampleRateHz;
  return crossings / 2 / durationSeconds;
}

const ffmpegEnabled = process.env.TEST_AUDIO_FFMPEG === '1';

test('extracts two language-tagged tracks with padding, offset and duration', {
  skip: !ffmpegEnabled,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-audio-ffmpeg-'));
  try {
    const sourcePath = join(root, 'source.mp4');
    await run('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=64x64:d=3:r=10',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=3',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000:duration=3',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-map',
      '2:a:0',
      '-c:v',
      'mpeg4',
      '-q:v',
      '5',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-metadata:s:a:0',
      'language=rus',
      '-metadata:s:a:1',
      'language=eng',
      '-shortest',
      sourcePath,
    ]);

    const sourceBytes = await readFile(sourcePath);
    const sourceSha256 = createHash('sha256').update(sourceBytes).digest('hex');
    const registry = new MemoryRegistry();
    const links = new MemoryLinks(registry);
    const sourceArtifact: AcceptedObject = {
      id: 'source-video',
      storageKey: sourcePath,
      sizeBytes: sourceBytes.byteLength,
      sha256: sourceSha256,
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
    const probe = new FfprobeMediaProbe();
    const validator = new RoleMediaValidator(probe, {
      decode: async () => undefined,
    });
    let sequence = 0;
    const intake = new MediaIntake(validator, objects, links, () => {
      sequence += 1;
      return `link-${sequence}`;
    });
    const extractor = new FfmpegAudioExtractor({ tempDirectory: root });
    const service = new AudioPreparationService({
      links,
      intake,
      media: extractor,
      stagingDirectory: join(root, 'staging'),
    });

    const sourceProbeResult = await probe.probe(sourcePath);
    const sourceDurationMs = sourceProbeResult.durationMs;
    assert.ok(sourceDurationMs !== null && sourceDurationMs > 2_500);

    const first = await service.prepare({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: sourceArtifact.id,
      track: { trackIndex: 0 },
      startMs: 500,
      endMs: 2_000,
      paddingMs: 250,
    });
    assert.equal(first.language, 'rus');
    assert.equal(first.track.trackIndex, 0);
    assert.equal(first.track.streamIndex, 1);
    assert.deepEqual(first.requestedRange, { startMs: 500, endMs: 2_000 });
    assert.deepEqual(first.actualRange, { startMs: 250, endMs: 2_250 });
    assert.equal(first.paddingMs, 250);
    assert.equal(first.offsetMs, 250);
    assert.ok(Math.abs(first.durationMs - 2_000) <= 100);
    assert.equal(first.metadata.sourceArtifactId, sourceArtifact.id);
    assert.equal(first.metadata.sourceSha256, sourceSha256);
    assert.equal(first.metadata.offsetMs, 250);
    const firstProbe = await probe.probe(first.artifact.storageKey);
    assert.equal(
      firstProbe.streams.filter((item) => item.kind === 'audio').length,
      1,
    );
    assert.equal(
      firstProbe.streams.filter((item) => item.kind === 'video').length,
      0,
    );
    const firstPcm = await runBuffer('ffmpeg', [
      '-v',
      'error',
      '-i',
      first.artifact.storageKey,
      '-f',
      's16le',
      '-acodec',
      'pcm_s16le',
      '-ac',
      '1',
      '-ar',
      '16000',
      'pipe:1',
    ]);
    const firstFrequency = frequencyHz(firstPcm);
    assert.ok(
      firstFrequency < 650,
      `unexpected first frequency ${firstFrequency}`,
    );

    const second = await service.prepare({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: sourceArtifact.id,
      track: { trackIndex: 1 },
      startMs: 500,
      endMs: 2_000,
      paddingMs: 250,
    });
    assert.equal(second.language, 'eng');
    assert.equal(second.track.trackIndex, 1);
    assert.equal(second.track.streamIndex, 2);
    assert.equal(second.offsetMs, 250);
    assert.ok(Math.abs(second.durationMs - 2_000) <= 100);
    const secondPcm = await runBuffer('ffmpeg', [
      '-v',
      'error',
      '-i',
      second.artifact.storageKey,
      '-f',
      's16le',
      '-acodec',
      'pcm_s16le',
      '-ac',
      '1',
      '-ar',
      '16000',
      'pipe:1',
    ]);
    const secondFrequency = frequencyHz(secondPcm);
    assert.ok(
      secondFrequency > 650,
      `unexpected second frequency ${secondFrequency}`,
    );

    const clipped = await service.prepare({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: sourceArtifact.id,
      track: { trackIndex: 0 },
      startMs: sourceDurationMs - 500,
      endMs: sourceDurationMs + 200,
      paddingMs: 500,
    });
    assert.equal(clipped.actualRange?.endMs, sourceDurationMs);
    assert.equal(clipped.offsetMs, sourceDurationMs - 1_000);
    assert.ok(Math.abs(clipped.durationMs - 1_000) <= 100);

    await assert.rejects(
      () =>
        service.prepare({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: sourceArtifact.id,
          track: { trackIndex: 0 },
          startMs: sourceDurationMs,
          endMs: sourceDurationMs + 200,
          paddingMs: 500,
        }),
      (error: unknown) =>
        error instanceof AudioExtractionError &&
        error.code === 'AUDIO_RANGE_EMPTY',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
