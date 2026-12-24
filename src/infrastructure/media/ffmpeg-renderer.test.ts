import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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
