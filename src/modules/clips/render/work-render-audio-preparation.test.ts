import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MediaIntake } from '../../sources/media-intake.js';
import type {
  ArtifactWithLink,
  WorkArtifactRepository,
} from '../../sources/work-artifacts.js';
import { WorkRenderError, WorkRenderService } from './work-render.js';
import type { WorkRenderAudioMixer } from './work-render-audio.js';

const source: ArtifactWithLink = {
  artifact: {
    id: 'source-1',
    storageKey: '/tmp/source.mp4',
    sizeBytes: 100,
    sha256: 'b'.repeat(64),
    mediaType: 'video/mp4',
  },
  link: {
    id: 'source-link',
    workId: 'work-1',
    artifactId: 'source-1',
    role: 'video',
    origin: 'upload',
    originRef: null,
    filename: 'source.mp4',
    actorId: 'actor-1',
    metadata: { probe: { durationMs: 1000 } },
    createdAt: new Date().toISOString(),
  },
};
const music: ArtifactWithLink = {
  artifact: {
    id: 'music-1',
    storageKey: '/tmp/music.mp3',
    sizeBytes: 50,
    sha256: 'a'.repeat(64),
    mediaType: 'audio/mpeg',
  },
  link: {
    id: 'music-link',
    workId: 'work-1',
    artifactId: 'music-1',
    role: 'audio',
    origin: 'upload',
    originRef: null,
    filename: 'music.mp3',
    actorId: 'actor-1',
    metadata: {},
    createdAt: new Date().toISOString(),
  },
};

function service(assets: ArtifactWithLink[]) {
  return new WorkRenderService(
    { render: async () => undefined },
    { inspect: async () => ({}) as never },
    { hasWork: async () => true },
    {
      findByOrigin: async () => undefined,
      create: async () => {
        throw new Error('unused');
      },
      list: async () => assets,
      get: async () => undefined,
    } as WorkArtifactRepository,
    {} as MediaIntake,
    '/tmp/staging',
    {
      run: async (operation) => operation(),
      cleanup: async () => undefined,
      markActive: () => () => undefined,
    },
  );
}

const request = {
  sourceArtifactId: 'source-1',
  startMs: 100,
  endMs: 700,
  audioMix: {
    source: {
      gainDb: 0,
      normalize: false,
      levelChanges: [],
      muteIntervals: [],
      fades: [{ startMs: 100, endMs: 500, direction: 'in' }],
    },
    music: {
      artifactId: 'music-1',
      sha256: 'a'.repeat(64),
      offsetMs: 0,
      loop: true,
      gainDb: -6,
      ducking: null,
    },
  },
};

test('preparation validates audio mix bounds and authorized digest-pinned audio links', async () => {
  const prepared = await service([source, music]).prepare(
    'work-1',
    'actor-1',
    request,
  );
  assert.equal(prepared.parameters.audioMix?.music?.sha256, 'a'.repeat(64));

  await assert.rejects(
    service([
      source,
      { ...music, artifact: { ...music.artifact, sha256: 'c'.repeat(64) } },
    ]).prepare('work-1', 'actor-1', request),
    (error) =>
      error instanceof WorkRenderError && error.code === 'INVALID_AUDIO_MIX',
  );

  await assert.rejects(
    service([source, music]).prepare('work-1', 'actor-1', {
      ...request,
      audioMix: {
        ...request.audioMix,
        source: {
          ...request.audioMix.source,
          fades: [{ startMs: 100, endMs: 601, direction: 'in' }],
        },
      },
    }),
    (error) =>
      error instanceof WorkRenderError && error.code === 'INVALID_AUDIO_MIX',
  );
});

test('final render stores audio settings and digest-pinned music in immutable inputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-render-audio-snapshot-'));
  let audioInput = '';
  let audioOutput = '';
  const captured: Array<Record<string, unknown>> = [];
  const audioMixer = {
    apply: async (input: {
      inputPath: string;
      outputPath: string;
      spec: unknown;
    }) => {
      audioInput = input.inputPath;
      audioOutput = input.outputPath;
      await writeFile(input.outputPath, 'muxed result');
    },
  } as unknown as WorkRenderAudioMixer;
  const intake = {
    accept: async (input: { metadata?: Record<string, unknown> }) => {
      const metadata = input.metadata ?? {};
      captured.push(metadata);
      return {
        artifact: {
          id: 'clip-1',
          storageKey: join(root, 'clip-1.mp4'),
          sizeBytes: 12,
          sha256: 'c'.repeat(64),
          mediaType: 'video/mp4',
        },
        link: {
          id: 'clip-link',
          workId: 'work-1',
          artifactId: 'clip-1',
          role: 'clip',
          origin: 'render',
          originRef: 'render:key:audio-mix-1',
          filename: 'render.mp4',
          actorId: 'actor-1',
          metadata,
          createdAt: new Date().toISOString(),
        },
        metadata,
        reused: false,
      };
    },
  } as unknown as MediaIntake;
  const resources = {
    run: async <T>(operation: () => Promise<T>) => operation(),
    cleanup: async () => undefined,
    markActive: () => () => undefined,
  };
  const serviceWithAudio = new WorkRenderService(
    {
      render: async (input: { outputPath: string }) => {
        await writeFile(input.outputPath, 'h264-only video');
      },
    },
    {
      inspect: async () => ({ passed: true, findings: [] }) as never,
    },
    { hasWork: async () => true },
    {
      findByOrigin: async () => undefined,
      create: async () => {
        throw new Error('unused');
      },
      list: async () => [source, music],
      get: async () => undefined,
    } as WorkArtifactRepository,
    intake,
    join(root, 'staging'),
    resources,
    undefined,
    undefined,
    undefined,
    audioMixer,
  );
  try {
    const pending = await serviceWithAudio.renderPending('work-1', 'actor-1', {
      ...request,
      idempotencyKey: 'audio-mix-1',
    });
    assert.match(audioInput, /render-video\.mp4$/);
    assert.match(audioOutput, /render\.mp4$/);
    assert.deepEqual(captured[0]?.audioMix, request.audioMix);
    assert.deepEqual(pending.registration.snapshot.inputs, [
      { artifactId: 'source-1', sha256: 'b'.repeat(64), sizeBytes: 100 },
      { artifactId: 'music-1', sha256: 'a'.repeat(64), sizeBytes: 50 },
    ]);
    const renderEditSpec = pending.registration.snapshot.render?.editSpec;
    assert.ok(renderEditSpec && typeof renderEditSpec === 'object');
    assert.equal(
      (renderEditSpec as { inputFiles: unknown[] }).inputFiles.length,
      2,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
