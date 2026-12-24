import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FfmpegExecutor } from '../infrastructure/media/ffmpeg-executor.js';
import { FfprobeMediaProbe } from '../infrastructure/media/ffprobe-media-probe.js';
import { ClipRenderer } from '../modules/clips/render/clip-renderer.js';

test('renders preview and final profiles with verified MP4 properties', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-test-'));
  const source = join(directory, 'source.mp4');
  const preview = join(directory, 'preview.mp4');
  const final = join(directory, 'final.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-movflags',
      '+faststart',
      source,
    ]);
    const renderer = new ClipRenderer(executor, probe);
    await renderer.render({
      inputPath: source,
      outputPath: preview,
      startMs: 333,
      endMs: 1666,
      profile: 'vertical-360-preview',
    });
    await renderer.render({
      inputPath: source,
      outputPath: final,
      startMs: 333,
      endMs: 1666,
      profile: 'vertical-1080-v1',
    });

    for (const [path, width, height] of [
      [preview, 360, 640],
      [final, 1080, 1920],
    ] as const) {
      const observed = await probe.probe(path);
      const video = observed.streams.find((stream) => stream.kind === 'video');
      const audio = observed.streams.find((stream) => stream.kind === 'audio');
      assert.equal(video?.codec, 'h264');
      assert.deepEqual([video?.width, video?.height], [width, height]);
      assert.equal(video?.sampleAspectRatio, '1:1');
      assert.equal(video?.frameRate, 30);
      assert.equal(audio?.codec, 'aac');
      assert.equal(audio?.sampleRate, 48000);
      assert.ok(Math.abs((observed.durationMs ?? 0) - 1333) <= 100);
      const bytes = await readFile(path);
      const moov = bytes.indexOf(Buffer.from('moov'));
      const mdat = bytes.indexOf(Buffer.from('mdat'));
      assert.ok(moov >= 0 && mdat >= 0 && moov < mdat);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
