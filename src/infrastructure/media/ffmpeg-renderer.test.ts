import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RenderValidationError } from '../../modules/clips/render/clip-renderer.js';
import {
  MediaResourceError,
  MediaResourceManager,
} from '../process/media-resources.js';
import { runBoundedProcess } from '../process/bounded-process.js';
import { FfmpegClipRenderer } from './ffmpeg-clip-renderer.js';
import { dialogueAudioFilter } from './ffmpeg-dialogue-audio.js';
import { PinnedCaptionFontVerifier } from './pinned-caption-font.js';

const probe = {
  streams: [
    {
      kind: 'video' as const,
      rotationDegrees: 0,
      index: 0,
      codec: 'h264',
      startTimeMs: 0,
      durationMs: 1000,
      width: 100,
      height: 100,
      frameRate: 30,
      averageFrameRate: 30,
      variableFrameRate: false,
      sampleAspectRatio: '1:1',
      displayAspectRatio: '1:1',
      channels: null,
      sampleRate: null,
      attachedPicture: false,
    },
  ],
  formatName: 'mp4',
  durationMs: 1000,
  startTimeMs: 0,
  sizeBytes: 1,
  bitRate: null,
};

test('verifies the pinned Cyrillic font bytes before rendering', async () => {
  await new PinnedCaptionFontVerifier().verify('dejavu-sans');
  await assert.rejects(
    () => new PinnedCaptionFontVerifier().verify('missing'),
    /CAPTION_FONT_UNKNOWN/,
  );
});

test('propagates timeout and commits a same-filesystem temporary output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-adapter-test-'));
  const inputPath = join(directory, 'input.mp4');
  const outputPath = join(directory, 'nested', 'output.mp4');
  let timeout: number | undefined;
  await writeFile(inputPath, 'input');
  const executor = {
    run: async (args: readonly string[], options?: { timeoutMs?: number }) => {
      timeout = options?.timeoutMs;
      await writeFile(args.at(-1) as string, 'rendered');
    },
  };
  try {
    await new FfmpegClipRenderer(executor, { probe: async () => probe }).render(
      { inputPath, outputPath, startMs: 0, endMs: 1000, timeoutMs: 12345 },
    );
    assert.equal(timeout, 12345);
    assert.equal(await readFile(outputPath, 'utf8'), 'rendered');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('does not probe or create output files when disk space is insufficient', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-adapter-test-'));
  const inputPath = join(directory, 'input.mp4');
  const outputPath = join(directory, 'output.mp4');
  let probed = false;
  let executed = false;
  await writeFile(inputPath, 'input');
  const resources = new MediaResourceManager({
    minFreeBytes: 100,
    freeBytes: async () => 0,
  });
  try {
    await assert.rejects(
      () =>
        new FfmpegClipRenderer(
          {
            run: async () => {
              executed = true;
            },
          },
          {
            probe: async () => {
              probed = true;
              return probe;
            },
          },
          resources,
        ).render({ inputPath, outputPath, startMs: 0, endMs: 1000 }),
      (error: unknown) =>
        error instanceof MediaResourceError &&
        error.code === 'DISK_SPACE_INSUFFICIENT',
    );
    assert.equal(probed, false);
    assert.equal(executed, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('burns ASS from an isolated working directory without changing the source', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-adapter-test-'));
  const inputPath = join(directory, 'input.mp4');
  const outputPath = join(directory, 'output.mp4');
  const subtitlePath = join(directory, 'captions with spaces.ass');
  await writeFile(inputPath, 'input');
  await writeFile(subtitlePath, 'ASS from operator');
  let observedCwd: string | undefined;
  let observedFilter = '';
  const executor = {
    run: async (args: readonly string[], options?: { cwd?: string }) => {
      observedCwd = options?.cwd;
      observedFilter = args[args.indexOf('-filter_complex') + 1] ?? '';
      assert.ok(observedCwd);
      assert.equal(
        await readFile(join(observedCwd, 'captions.ass'), 'utf8'),
        'ASS from operator',
      );
      await writeFile(args.at(-1) as string, 'rendered');
    },
  };
  try {
    await new FfmpegClipRenderer(executor, { probe: async () => probe }).render(
      {
        inputPath,
        outputPath,
        startMs: 0,
        endMs: 1000,
        subtitlePath,
      },
    );
    assert.match(observedFilter, /fps=30,ass=captions\.ass\[v\]/);
    assert.equal(await readFile(outputPath, 'utf8'), 'rendered');
    assert.equal(await readFile(subtitlePath, 'utf8'), 'ASS from operator');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('applies the framing map to the source before canvas composition', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-adapter-test-'));
  const inputPath = join(directory, 'input.mp4');
  const outputPath = join(directory, 'output.mp4');
  await writeFile(inputPath, 'input');
  let observedFilter = '';
  const executor = {
    run: async (args: readonly string[]) => {
      observedFilter = args[args.indexOf('-filter_complex') + 1] ?? '';
      await writeFile(args.at(-1) as string, 'rendered');
    },
  };
  try {
    await new FfmpegClipRenderer(executor, { probe: async () => probe }).render(
      {
        inputPath,
        outputPath,
        startMs: 0,
        endMs: 1000,
        profile: 'vertical-360-preview',
        framing: {
          mode: 'face',
          sourceWidth: 100,
          sourceHeight: 100,
          boxes: [
            { startMs: 0, x: 20, y: 0, width: 60, height: 60 },
            { startMs: 500, x: 0, y: 20, width: 60, height: 60 },
          ],
        },
      },
    );
    assert.match(observedFilter, /crop=w=60:h=60/);
    assert.match(observedFilter, /if\(lt\(t,0\.500\)/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects a layout with an out-of-bounds window before running FFmpeg', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-adapter-test-'));
  const inputPath = join(directory, 'input.mp4');
  let probed = false;
  let executed = false;
  await writeFile(inputPath, 'input');
  try {
    await assert.rejects(
      () =>
        new FfmpegClipRenderer(
          {
            run: async () => {
              executed = true;
            },
          },
          {
            probe: async () => {
              probed = true;
              return probe;
            },
          },
        ).render({
          inputPath,
          outputPath: join(directory, 'output.mp4'),
          startMs: 0,
          endMs: 1000,
          layout: {
            kind: 'contain',
            centerX: 0.1,
            centerY: 0.5,
            widthByWidth: 1,
            heightByHeight: 1,
            background: { kind: 'blur' },
          },
        }),
      (error: unknown) =>
        error instanceof RenderValidationError &&
        error.field === 'layout.window',
    );
    assert.equal(probed, false);
    assert.equal(executed, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('loops an image background and composes it below an existing banner', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-image-background-'));
  const inputPath = join(directory, 'input.mp4');
  const backgroundPath = join(directory, 'background.png');
  const bannerPath = join(directory, 'banner.png');
  const outputPath = join(directory, 'output.mp4');
  await writeFile(inputPath, 'input');
  await writeFile(backgroundPath, 'background');
  await writeFile(bannerPath, 'banner');
  let observed: readonly string[] = [];
  try {
    await new FfmpegClipRenderer(
      {
        run: async (args) => {
          observed = args;
          await writeFile(args.at(-1) as string, 'rendered');
        },
      },
      { probe: async () => probe },
    ).render({
      inputPath,
      outputPath,
      startMs: 0,
      endMs: 500,
      profile: 'vertical-360-preview',
      layout: {
        kind: 'contain',
        centerX: 0.5,
        centerY: 0.5,
        widthByWidth: 0.8,
        heightByHeight: 0.8,
        background: {
          kind: 'image',
          artifactId: 'background-1',
          sha256: 'a'.repeat(64),
          fit: 'contain',
          focusX: 0.25,
          focusY: 0.75,
        },
      },
      background: {
        inputPath: backgroundPath,
        streamIndex: 0,
        kind: 'image',
        fit: 'contain',
        focusX: 0.25,
        focusY: 0.75,
      },
      banner: {
        inputPath: bannerPath,
        streamIndex: 0,
        interval: { startMs: 100, endMs: 400 },
        rect: { x: 0, y: 0, width: 1080, height: 1920 },
      },
    });

    const backgroundInput = observed.indexOf(backgroundPath);
    assert.ok(backgroundInput > 0);
    assert.deepEqual(observed.slice(backgroundInput - 6, backgroundInput), [
      '-loop',
      '1',
      '-framerate',
      '30',
      '-noautorotate',
      '-i',
    ]);
    const filter = observed[observed.indexOf('-filter_complex') + 1] ?? '';
    assert.match(filter, /\[2:0\]scale=.*\[background0\]/);
    assert.match(filter, /\[base\]format=yuv444p\[base\]/);
    assert.match(filter, /\[1:0\]trim=end_frame=1.*\[banner\]/);
    assert.match(filter, /\[base\]\[banner\]overlay=/);
    assert.doesNotMatch(filter, /\[2:1\]/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('loops video backgrounds without mapping their audio and rejects short non-looping video', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-video-background-'));
  const inputPath = join(directory, 'input.mp4');
  const backgroundPath = join(directory, 'background.mp4');
  const outputPath = join(directory, 'output.mp4');
  await writeFile(inputPath, 'input');
  await writeFile(backgroundPath, 'background');
  const backgroundProbe = {
    ...probe,
    durationMs: 1000,
    streams: [
      probe.streams[0],
      {
        ...probe.streams[0],
        index: 1,
        kind: 'audio' as const,
        codec: 'aac',
        width: null,
        height: null,
        frameRate: null,
        averageFrameRate: null,
        sampleAspectRatio: null,
        displayAspectRatio: null,
        rotationDegrees: null,
        channels: 2,
        sampleRate: 48000,
      },
    ],
  };
  let calls = 0;
  let observed: readonly string[] = [];
  try {
    const renderer = new FfmpegClipRenderer(
      {
        run: async (args) => {
          calls += 1;
          observed = args;
          await writeFile(args.at(-1) as string, 'rendered');
        },
      },
      {
        probe: async (path) =>
          path === backgroundPath ? backgroundProbe : probe,
      },
    );
    const layout = {
      kind: 'contain' as const,
      centerX: 0.5,
      centerY: 0.5,
      widthByWidth: 0.8,
      heightByHeight: 0.8,
      background: {
        kind: 'video' as const,
        artifactId: 'background-1',
        sha256: 'a'.repeat(64),
        fit: 'cover' as const,
        focusX: 0.5,
        focusY: 0.5,
        startMs: 250,
        loop: true,
      },
    };
    await renderer.render({
      inputPath,
      outputPath,
      startMs: 0,
      endMs: 2000,
      profile: 'vertical-360-preview',
      layout,
      background: {
        inputPath: backgroundPath,
        streamIndex: 0,
        kind: 'video',
        fit: 'cover',
        focusX: 0.5,
        focusY: 0.5,
        startMs: 250,
        loop: true,
      },
    });

    assert.ok(observed.includes('-stream_loop'));
    assert.equal(observed[observed.indexOf('-stream_loop') + 1], '-1');
    const filter = observed[observed.indexOf('-filter_complex') + 1] ?? '';
    assert.match(filter, /\[1:0\]scale=.*trim=start=0\.25:duration=2/s);
    assert.match(filter, /\[background0\],?/);
    assert.doesNotMatch(filter, /\[1:1\]/);

    const callsBeforeReject = calls;
    await assert.rejects(
      () =>
        renderer.render({
          inputPath,
          outputPath: join(directory, 'short.mp4'),
          startMs: 0,
          endMs: 1000,
          profile: 'vertical-360-preview',
          layout: {
            ...layout,
            background: { ...layout.background, startMs: 500, loop: false },
          },
          background: {
            inputPath: backgroundPath,
            streamIndex: 0,
            kind: 'video',
            fit: 'cover',
            focusX: 0.5,
            focusY: 0.5,
            startMs: 500,
            loop: false,
          },
        }),
      /BACKGROUND_VIDEO_TOO_SHORT/,
    );
    assert.equal(calls, callsBeforeReject);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('FFmpeg keeps audio inside a dialogue window and mutes later background', async () => {
  const filter = dialogueAudioFilter([{ startMs: 100, endMs: 500 }], 0);
  const audio = await runBoundedProcess(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1',
      '-af',
      filter,
      '-ac',
      '1',
      '-ar',
      '8000',
      '-f',
      's16le',
      'pipe:1',
    ],
    { maxStdoutBytes: 32_000 },
  );
  assert.equal(audio.code, 0, audio.stderr);
  const samples = new Int16Array(
    audio.stdout.buffer,
    audio.stdout.byteOffset,
    audio.stdout.length / 2,
  );
  assert.ok(
    samples.subarray(1600, 3200).some((sample) => Math.abs(sample) > 25),
  );
  assert.ok(samples.subarray(4800, 7200).every((sample) => sample === 0));
});
