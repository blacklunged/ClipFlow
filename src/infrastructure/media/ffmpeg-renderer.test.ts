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
import { FfmpegClipRenderer } from './ffmpeg-clip-renderer.js';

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
