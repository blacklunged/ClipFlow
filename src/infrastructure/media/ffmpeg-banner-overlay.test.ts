import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FfmpegClipRenderer } from './ffmpeg-clip-renderer.js';
import { FfmpegExecutor } from './ffmpeg-executor.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';
import { runBoundedProcess } from '../process/bounded-process.js';
import { buildPngBannerOverlay } from './ffmpeg-banner-overlay.js';
import { RENDER_PROFILES } from '../../modules/clips/render/clip-renderer.js';

test('builds a half-open PNG overlay before ASS with safe banner coordinates', () => {
  const graph = buildPngBannerOverlay(
    'trim=start=0:end=1,fps=30',
    {
      inputPath: '/tmp/banner.png',
      streamIndex: 2,
      interval: { startMs: 500, endMs: 1000 },
      rect: { x: 101, y: 103, width: 301, height: 303 },
    },
    RENDER_PROFILES['vertical-360-preview'],
    'captions.ass',
  );
  assert.match(graph, /\[1:2\]trim=end_frame=1/);
  assert.match(graph, /gte\(t,0\.5\)\*lt\(t,1\)/);
  assert.match(graph, /format=yuv444:alpha=straight/);
  assert.match(graph, /format=yuv420p,ass=captions\.ass\[v\]/);
  assert.throws(
    () =>
      buildPngBannerOverlay(
        'null',
        {
          inputPath: '/tmp/banner.png',
          streamIndex: 0,
          interval: { startMs: 0, endMs: 1000 },
          rect: { x: 0, y: 0, width: 1080, height: 1920 },
          video: {
            startMs: 0,
            key: { color: '00ff00', similarity: 0.1, blend: 0 },
          },
        },
        RENDER_PROFILES['vertical-360-preview'],
      ),
    /BANNER_VIDEO_UNSUPPORTED/,
  );
  assert.throws(
    () =>
      buildPngBannerOverlay(
        'null',
        {
          inputPath: '/tmp/banner.png',
          streamIndex: -1,
          interval: { startMs: 0, endMs: 1000 },
          rect: { x: 0, y: 0, width: 1080, height: 1920 },
        },
        RENDER_PROFILES['vertical-360-preview'],
      ),
    /INVALID_BANNER: streamIndex/,
  );
});

async function pixelAt(
  path: string,
  frame: number,
  x: number,
  y: number,
): Promise<number[]> {
  const result = await runBoundedProcess(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-vf',
      `select=eq(n\\,${frame}),format=rgb24,crop=1:1:${x}:${y}`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { maxStdoutBytes: 16, maxStderrBytes: 64 * 1024 },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.length, 3);
  return [...result.stdout];
}

test('renders a transparent RGB PNG in both profiles only during its interval', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-png-overlay-'));
  const source = join(directory, 'source.mp4');
  const banner = join(directory, 'banner.png');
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
      'color=black:size=320x180:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000',
      '-t',
      '1.2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      source,
    ]);
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      "nullsrc=s=300x300:r=1,format=rgba,geq=r=255:g=0:b=0:a='if(between(X\\,30\\,269)*between(Y\\,30\\,269)\\,128\\,0)'",
      '-frames:v',
      '1',
      '-c:v',
      'png',
      '-pix_fmt',
      'rgba',
      banner,
    ]);
    const pngProbe = await probe.probe(banner);
    assert.equal(pngProbe.streams[0]?.index, 0);
    const alphaCheck = await runBoundedProcess(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        banner,
        '-frames:v',
        '1',
        '-pix_fmt',
        'rgba',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      { maxStdoutBytes: 300 * 300 * 4, maxStderrBytes: 64 * 1024 },
    );
    assert.equal(alphaCheck.code, 0, alphaCheck.stderr);
    assert.equal(alphaCheck.stdout[3], 0);
    assert.ok((alphaCheck.stdout[(150 * 300 + 150) * 4 + 3] ?? 0) > 0);

    for (const profile of [
      'vertical-360-preview',
      'vertical-1080-v1',
    ] as const) {
      const output = join(directory, `${profile}.mp4`);
      const factor = profile === 'vertical-360-preview' ? 1 / 3 : 1;
      await new FfmpegClipRenderer(executor, probe).render({
        inputPath: source,
        outputPath: output,
        startMs: 0,
        endMs: 1200,
        profile,
        banner: {
          inputPath: banner,
          streamIndex: pngProbe.streams[0]?.index ?? 0,
          interval: { startMs: 500, endMs: 1000 },
          rect: { x: 101, y: 103, width: 301, height: 303 },
        },
      });
      const centerX = Math.floor((101 + 150) * factor);
      const centerY = Math.floor((103 + 150) * factor);
      const outsideX = Math.floor((101 + 301 + 20) * factor);
      const outsideY = centerY;
      for (const [frame, visible] of [
        [14, false],
        [15, true],
        [29, true],
        [30, false],
      ] as const) {
        const [red, green] = await pixelAt(output, frame, centerX, centerY);
        assert.equal(
          (red ?? 0) > 40 && (green ?? 0) < 40,
          visible,
          `${profile} frame ${frame}`,
        );
        const outside = await pixelAt(output, frame, outsideX, outsideY);
        assert.ok(
          (outside[0] ?? 255) < 20,
          `${profile} outside frame ${frame}`,
        );
      }
      const rendered = await probe.probe(output);
      assert.ok(rendered.streams.some((stream) => stream.kind === 'audio'));
      assert.ok(Math.abs((rendered.durationMs ?? 0) - 1200) <= 100);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
