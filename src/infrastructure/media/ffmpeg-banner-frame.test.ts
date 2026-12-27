import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runBoundedProcess } from '../process/bounded-process.js';
import { FfmpegBannerFrameExtractor } from './ffmpeg-banner-frame.js';

const ffmpeg = process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg';

async function available(): Promise<boolean> {
  try {
    const result = await runBoundedProcess(ffmpeg, ['-version'], {
      timeoutMs: 5_000,
      maxStdoutBytes: 16 * 1024,
      maxStderrBytes: 1024,
    });
    return result.code === 0;
  } catch {
    return false;
  }
}

test('rejects unsafe dimensions and degenerate crop areas before probing', async () => {
  const extractor = new FfmpegBannerFrameExtractor();
  const request = {
    inputPath: '/missing/input.mp4',
    outputPath: '/tmp/output.png',
    positionMs: 0,
    crop: { x: 0, y: 0, width: 0, height: 1 },
    width: 8,
    height: 8,
  };
  await assert.rejects(extractor.extract(request), RangeError);
  await assert.rejects(
    extractor.extract({
      ...request,
      crop: { ...request.crop, width: 1 },
      positionMs: Number.NaN,
    }),
    RangeError,
  );
});

test('extracts an SAR-corrected display-space crop to a transparent PNG', async (context) => {
  if (!(await available())) {
    context.skip('ffmpeg is unavailable');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-banner-frame-'));
  const inputPath = join(directory, 'source.mp4');
  const outputPath = join(directory, 'banner.png');
  try {
    const generated = await runBoundedProcess(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=red:s=16x8:r=1:d=1',
        '-vf',
        'setsar=2/1',
        '-frames:v',
        '1',
        '-y',
        inputPath,
      ],
      { timeoutMs: 10_000, maxStdoutBytes: 1024, maxStderrBytes: 4096 },
    );
    assert.equal(generated.code, 0, generated.stderr);
    await new FfmpegBannerFrameExtractor().extract({
      inputPath,
      outputPath,
      positionMs: 0,
      crop: { x: 16, y: 0, width: 16, height: 8 },
      width: 16,
      height: 16,
    });
    const png = await readFile(outputPath);
    assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), 16);
    assert.equal(png.readUInt32BE(20), 16);
    const pixels = await runBoundedProcess(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        outputPath,
        '-frames:v',
        '1',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        'pipe:1',
      ],
      { timeoutMs: 10_000, maxStdoutBytes: 16 * 16 * 4, maxStderrBytes: 4096 },
    );
    assert.equal(pixels.code, 0, pixels.stderr);
    assert.equal(pixels.stdout.length, 16 * 16 * 4);
    assert.equal(pixels.stdout[3], 0, 'top padding should be transparent');
    assert.equal(
      pixels.stdout[(8 * 16 + 8) * 4 + 3],
      255,
      'cropped image should be opaque',
    );

    const rotatedPath = join(directory, 'rotated.mp4');
    const rotated = await runBoundedProcess(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-display_rotation:v:0',
        '90',
        '-i',
        inputPath,
        '-c',
        'copy',
        rotatedPath,
      ],
      { timeoutMs: 10_000, maxStdoutBytes: 1024, maxStderrBytes: 4096 },
    );
    assert.equal(rotated.code, 0, rotated.stderr);
    await new FfmpegBannerFrameExtractor().extract({
      inputPath: rotatedPath,
      outputPath,
      positionMs: 0,
      crop: { x: 0, y: 16, width: 8, height: 16 },
      width: 8,
      height: 16,
    });
    const rotatedPng = await readFile(outputPath);
    assert.equal(rotatedPng.readUInt32BE(16), 8);
    assert.equal(rotatedPng.readUInt32BE(20), 16);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
