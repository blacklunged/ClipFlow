import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MediaIntake } from '../../sources/media-intake.js';
import type {
  ArtifactWithLink,
  WorkArtifactRepository,
} from '../../sources/work-artifacts.js';
import type { RegisterAcceptedClipVersionInput } from '../library/library.js';
import {
  buildAudioFilter,
  buildVideoFilter,
  RENDER_PROFILES,
  RenderValidationError,
  validateRenderRequest,
} from './clip-renderer.js';
import { WorkRenderError, WorkRenderService } from './work-render.js';

const probe = {
  formatName: 'mov,mp4',
  durationMs: 10000,
  startTimeMs: 0,
  sizeBytes: 1,
  bitRate: null,
  streams: [
    {
      kind: 'video' as const,
      codec: 'h264',
      startTimeMs: 0,
      durationMs: 10000,
      width: 1920,
      height: 1080,
      frameRate: 30,
      averageFrameRate: 30,
      variableFrameRate: false,
      sampleAspectRatio: '1:1',
      displayAspectRatio: '16:9',
      rotationDegrees: 0,
      channels: null,
      sampleRate: null,
      index: 0,
      attachedPicture: false,
    },
  ],
};

test('builds exact half-open video and audio trims', () => {
  const video = buildVideoFilter(
    RENDER_PROFILES['vertical-360-preview'],
    1234,
    4567,
    probe.streams[0],
  );
  assert.match(video, /trim=start=1\.234:end=4\.567/);
  assert.match(video, /setpts=PTS-STARTPTS/);
  assert.equal(
    buildAudioFilter(1234, 4567),
    'atrim=start=1.234:end=4.567,asetpts=PTS-STARTPTS',
  );
  assert.match(buildAudioFilter(1234, 4567, false), /anullsrc=r=48000/);
});

test('applies rotation once and preserves a square-pixel letterboxed frame', () => {
  const rotated = {
    ...probe,
    streams: [
      { ...probe.streams[0], rotationDegrees: 90, sampleAspectRatio: '4:3' },
    ],
  };
  const filter = buildVideoFilter(
    RENDER_PROFILES['vertical-360-preview'],
    0,
    1000,
    rotated.streams[0],
  );
  assert.match(filter, /transpose=cclock/);
  assert.equal((filter.match(/transpose=/g) ?? []).length, 1);
  assert.ok(
    filter.indexOf('scale=iw*sar:ih') < filter.indexOf('transpose=cclock'),
  );
  assert.match(filter, /setsar=1/);
  assert.match(filter, /scale=360:640:force_original_aspect_ratio=decrease/);
  assert.match(filter, /pad=360:640:\(ow-iw\)\/2:\(oh-ih\)\/2:color=black/);
});

test('rejects invalid render boundaries', async () => {
  await assert.throws(
    () =>
      validateRenderRequest({
        inputPath: 'x',
        outputPath: 'y',
        startMs: -1,
        endMs: 2,
      }),
    (error: unknown) =>
      error instanceof RenderValidationError && error.field === 'startMs',
  );
  await assert.throws(
    () =>
      validateRenderRequest({
        inputPath: 'x',
        outputPath: 'y',
        startMs: 0,
        endMs: 2,
        subtitlePath: ' ',
      }),
    (error: unknown) =>
      error instanceof RenderValidationError && error.field === 'subtitlePath',
  );
});

test('queues a second render instead of rejecting it as busy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-work-render-'));
  try {
    const source: ArtifactWithLink = {
      artifact: {
        id: 'video-1',
        storageKey: join(root, 'source.mp4'),
        sizeBytes: 1,
        sha256: 'a'.repeat(64),
      },
      link: {
        id: 'link-1',
        workId: 'work-1',
        artifactId: 'video-1',
        role: 'video',
        origin: 'upload',
        originRef: null,
        filename: 'source.mp4',
        actorId: 'actor-1',
        metadata: { probe: { durationMs: 10_000 } },
        createdAt: new Date().toISOString(),
      },
    };
    const links = {
      findByOrigin: async () => undefined,
      create: async () => {
        throw new Error('unused');
      },
      list: async () => [source],
      get: async () => undefined,
    } as WorkArtifactRepository;
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const renderRequests: Array<{
      subtitlePath?: string;
      startMs: number;
    }> = [];
    const renderer = {
      render: async (request: {
        outputPath: string;
        startMs: number;
        subtitlePath?: string;
      }): Promise<void> => {
        renderRequests.push(request);
        if (request.subtitlePath)
          assert.match(
            await readFile(request.subtitlePath, 'utf8'),
            /\[Script Info\]/,
          );
        order.push(request.startMs === 0 ? 'first' : 'second');
        if (order.length === 1) {
          firstStarted();
          await gate;
        }
        await writeFile(request.outputPath, 'rendered');
      },
    };
    const quality = {
      passed: true,
      observed: {
        formatName: 'mp4',
        durationMs: 500,
        videoDurationMs: 500,
        audioDurationMs: null,
        hasVideo: true,
        hasAudio: false,
        videoCodec: 'h264',
        audioCodec: null,
        audioSilent: null,
      },
      findings: [],
    };
    const acceptedMetadata: Array<Record<string, unknown>> = [];
    const registrations: RegisterAcceptedClipVersionInput[] = [];
    const registrar = {
      async registerAccepted(input: RegisterAcceptedClipVersionInput) {
        registrations.push(input);
        return { version: {} as never, reused: false };
      },
    };
    const intake = {
      accept: async (input: { metadata?: Record<string, unknown> }) => {
        const metadata = input.metadata ?? {};
        acceptedMetadata.push(metadata);
        return {
          artifact: {
            id: 'clip-1',
            storageKey: join(root, 'clip-1.mp4'),
            sizeBytes: 8,
            sha256: 'b'.repeat(64),
          },
          link: {
            id: 'clip-link',
            workId: 'work-1',
            artifactId: 'clip-1',
            role: 'clip',
            origin: 'render',
            originRef: 'render:run:test',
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
    let resourceTail = Promise.resolve();
    const resources = {
      run: async <T>(operation: () => Promise<T>) => {
        const previous = resourceTail;
        let release!: () => void;
        resourceTail = new Promise<void>((resolve) => {
          release = resolve;
        });
        await previous;
        try {
          return await operation();
        } finally {
          release();
        }
      },
      cleanup: async () => undefined,
      markActive: () => () => undefined,
    };
    const captionCalls: unknown[] = [];
    const captions = {
      export: async (...args: unknown[]) => {
        captionCalls.push(args);
        return {
          content: '[Script Info]\n  \n',
          cues: [{ startMs: 0, endMs: 500, text: 'Привет' }],
        };
      },
    };
    let qualityChecks = 0;
    const service = new WorkRenderService(
      renderer,
      {
        inspect: async () => {
          qualityChecks += 1;
          return quality;
        },
      },
      { hasWork: async () => true },
      links,
      intake,
      join(root, 'staging'),
      resources,
      captions,
      registrar,
    );
    await assert.rejects(
      service.render('work-1', 'actor-1', {
        sourceArtifactId: 'video-1',
        startMs: 0,
        endMs: 500,
        captions: { transcriptId: ' ', revision: 1 },
      }),
      (error: unknown) =>
        error instanceof WorkRenderError && error.code === 'INVALID_REQUEST',
    );
    const first = service.render('work-1', 'actor-1', {
      sourceArtifactId: 'video-1',
      startMs: 0,
      endMs: 500,
      profile: 'vertical-360-preview',
      captions: { transcriptId: 'transcript-1', revision: 2 },
    });
    await started;
    const second = service.render('work-1', 'actor-1', {
      sourceArtifactId: 'video-1',
      startMs: 100,
      endMs: 600,
      profile: 'vertical-360-preview',
    });
    let secondSettled = false;
    void second.finally(() => {
      secondSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(secondSettled, false);
    assert.deepEqual(order, ['first']);
    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(order, ['first', 'second']);
    assert.deepEqual(captionCalls, [
      [
        'work-1',
        'actor-1',
        'transcript-1',
        'ass',
        {
          revision: 2,
          startMs: 0,
          endMs: 500,
          style: {
            fontId: 'dejavu-sans',
            fontSize: 64,
            wordHighlight: false,
            family: 'DejaVu Sans',
            version: '2.37-8',
            sha256:
              'ae7b7855e115a5966d8b1b3f80f254ccc117ec86f9965e202ee2940453837280',
          },
        },
      ],
    ]);
    assert.deepEqual(acceptedMetadata[0]?.captions, {
      transcriptId: 'transcript-1',
      revision: 2,
    });
    const expectedAssSha256 = createHash('sha256')
      .update('[Script Info]\n  \n', 'utf8')
      .digest('hex');
    assert.equal(acceptedMetadata[0]?.assSha256, expectedAssSha256);
    assert.equal(acceptedMetadata[1]?.assSha256, undefined);
    assert.equal(qualityChecks, 2);
    assert.equal(registrations.length, 2);
    assert.equal(registrations[0]?.snapshot.profile, 'vertical-360-preview');
    assert.deepEqual(registrations[0]?.snapshot.captions, {
      transcriptId: 'transcript-1',
      revision: 2,
    });
    assert.deepEqual(registrations[0]?.snapshot.inputs, [
      { artifactId: 'video-1', sha256: 'a'.repeat(64), sizeBytes: 1 },
    ]);
    assert.deepEqual(registrations[0]?.snapshot.render?.editSpec, {
      schemaVersion: 1,
      kind: 'editSpec',
      sourceArtifactId: 'video-1',
      outputDurationMs: 500,
      profileRef: 'vertical-360-preview',
      inputFiles: [{ id: 'video-1', sha256: 'a'.repeat(64), sizeBytes: 1 }],
      timeMap: [
        {
          inputFileId: 'video-1',
          sourceStartMs: 0,
          sourceEndMs: 500,
          outputStartMs: 0,
          outputEndMs: 500,
        },
      ],
      effects: [
        {
          kind: 'captions',
          transcriptId: 'transcript-1',
          revision: 2,
          style: {
            fontId: 'dejavu-sans',
            fontSize: 64,
            wordHighlight: false,
            family: 'DejaVu Sans',
            version: '2.37-8',
            sha256:
              'ae7b7855e115a5966d8b1b3f80f254ccc117ec86f9965e202ee2940453837280',
          },
        },
      ],
    });
    assert.equal(
      registrations[0]?.snapshot.render?.assSha256,
      expectedAssSha256,
    );
    assert.deepEqual(registrations[0]?.snapshot.render?.boundaries, {
      startMs: 0,
      endMs: 500,
      durationMs: 500,
    });
    assert.deepEqual(registrations[1]?.snapshot.captions, null);
    assert.deepEqual(registrations[1]?.snapshot.render?.editSpec, {
      schemaVersion: 1,
      kind: 'editSpec',
      sourceArtifactId: 'video-1',
      outputDurationMs: 500,
      profileRef: 'vertical-360-preview',
      inputFiles: [{ id: 'video-1', sha256: 'a'.repeat(64), sizeBytes: 1 }],
      timeMap: [
        {
          inputFileId: 'video-1',
          sourceStartMs: 100,
          sourceEndMs: 600,
          outputStartMs: 0,
          outputEndMs: 500,
        },
      ],
      effects: [],
    });
    assert.match(renderRequests[0]?.subtitlePath ?? '', /captions\.ass$/);
    assert.equal(renderRequests[1]?.subtitlePath, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
