import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AudioMixExecutor } from '../infrastructure/media/audio-mix-executor.js';
import { FfmpegExecutor } from '../infrastructure/media/ffmpeg-executor.js';
import { FfprobeMediaProbe } from '../infrastructure/media/ffprobe-media-probe.js';
import { WorkRenderAudioMixer } from '../modules/clips/render/work-render-audio.js';

test('work render audio keeps the rendered H.264 stream while replacing audio', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-render-audio-int-'));
  const ffmpeg = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  const inputPath = join(root, 'render-video.mp4');
  const musicPath = join(root, 'music.wav');
  const outputPath = join(root, 'render.mp4');
  try {
    await ffmpeg.run(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=320x240:r=30:d=1',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=1',
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        '-y',
        inputPath,
      ],
      { resourcePath: root, timeoutMs: 30_000 },
    );
    await ffmpeg.run(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=880:sample_rate=48000:duration=1',
        '-c:a',
        'pcm_s16le',
        '-y',
        musicPath,
      ],
      { resourcePath: root, timeoutMs: 30_000 },
    );
    const musicSha = createHash('sha256')
      .update(await readFile(musicPath))
      .digest('hex');
    const mixer = new WorkRenderAudioMixer(
      new AudioMixExecutor(ffmpeg, probe),
      ffmpeg,
    );
    await mixer.apply({
      inputPath,
      outputPath,
      musicPath,
      durationMs: 1000,
      spec: {
        source: {
          gainDb: -3,
          normalize: false,
          levelChanges: [],
          muteIntervals: [],
          fades: [],
        },
        music: {
          artifactId: 'music-1',
          sha256: musicSha,
          offsetMs: 0,
          loop: true,
          gainDb: -9,
          ducking: null,
        },
      },
    });
    const output = await probe.probe(outputPath);
    assert.equal(
      output.streams.find((stream) => stream.kind === 'video')?.codec,
      'h264',
    );
    assert.ok(output.streams.some((stream) => stream.kind === 'audio'));
    assert.ok(Math.abs((output.durationMs ?? 0) - 1000) <= 150);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
