import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RENDER_PROFILES } from '../../modules/clips/render/clip-renderer.js';
import { runBoundedProcess } from '../process/bounded-process.js';
import { buildBannerOverlay } from './ffmpeg-banner-overlay.js';
import { FfmpegClipRenderer } from './ffmpeg-clip-renderer.js';
import { FfmpegExecutor } from './ffmpeg-executor.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';

test('builds half-open PNG and keyed-video overlays before ASS', () => {
  const graph = buildBannerOverlay(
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
  assert.match(graph, /scale=100:101:force_original_aspect_ratio=decrease/);
  const keyedGraph = buildBannerOverlay(
    'null',
    {
      inputPath: '/tmp/banner.mp4',
      streamIndex: 4,
      interval: { startMs: 200, endMs: 900 },
      rect: { x: 1, y: 1, width: 3, height: 3 },
      video: {
        startMs: 125,
        key: { color: '00fF00', similarity: 0.1, blend: 0.03 },
      },
    },
    RENDER_PROFILES['vertical-360-preview'],
  );
  assert.match(
    keyedGraph,
    /\[1:4\]setpts=PTS-STARTPTS,trim=start=0\.125:end=0\.825/,
  );
  assert.match(keyedGraph, /setpts=PTS-STARTPTS\+0\.2\/TB,fps=30/);
  assert.match(keyedGraph, /chromakey=0x00fF00:0\.1:0\.03/);
  assert.match(keyedGraph, /overlay=x=0:y=0/);
  assert.match(keyedGraph, /gte\(t,0\.2\)\*lt\(t,0\.9\)/);
  assert.match(
    buildBannerOverlay(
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
    /scale=360:640:force_original_aspect_ratio=decrease/,
  );
  assert.throws(
    () =>
      buildBannerOverlay(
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
  for (const key of [
    { color: '00ff00;drawbox', similarity: 0.1, blend: 0 },
    { color: '00ff00', similarity: Number.NaN, blend: 0 },
    { color: '00ff00', similarity: 0.1, blend: 1.01 },
  ]) {
    assert.throws(
      () =>
        buildBannerOverlay(
          'null',
          {
            inputPath: '/tmp/banner.mp4',
            streamIndex: 0,
            interval: { startMs: 0, endMs: 1000 },
            rect: { x: 0, y: 0, width: 1080, height: 1920 },
            video: { startMs: 0, key },
          },
          RENDER_PROFILES['vertical-360-preview'],
        ),
      /INVALID_BANNER: video\.key\./,
    );
  }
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

test('renders a silent chromakey video layer from its offset with aspect ratio preserved', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-video-overlay-'));
  const source = join(directory, 'source.mp4');
  const banner = join(directory, 'banner.mp4');
  const output = join(directory, 'output.mp4');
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
      '-shortest',
      source,
    ]);
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=green:size=160x90:rate=30,drawbox=x=0:y=0:w=iw:h=ih/4:color=red:t=fill',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=220:sample_rate=48000',
      '-t',
      '1.2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      banner,
    ]);
    const bannerProbe = await probe.probe(banner);
    const bannerVideo = bannerProbe.streams.find(
      (stream) => stream.kind === 'video',
    );
    assert.ok(bannerVideo);
    await new FfmpegClipRenderer(executor, probe).render({
      inputPath: source,
      outputPath: output,
      startMs: 0,
      endMs: 1200,
      profile: 'vertical-360-preview',
      banner: {
        inputPath: banner,
        streamIndex: bannerVideo.index,
        interval: { startMs: 300, endMs: 900 },
        rect: { x: 100, y: 300, width: 600, height: 400 },
        video: {
          startMs: 200,
          key: { color: '00ff00', similarity: 0.2, blend: 0.05 },
        },
      },
    });

    const [red, green] = await pixelAt(output, 12, 100, 120);
    assert.ok((red ?? 0) > 60 && (green ?? 0) < 70, 'red part is visible');
    const [keyedRed, keyedGreen, keyedBlue] = await pixelAt(
      output,
      12,
      100,
      150,
    );
    assert.ok(
      (keyedRed ?? 255) < 25 &&
        (keyedGreen ?? 255) < 35 &&
        (keyedBlue ?? 255) < 25,
      `green part is transparent: ${keyedRed},${keyedGreen},${keyedBlue}`,
    );
    const [beforeRed] = await pixelAt(output, 8, 100, 120);
    const [afterRed] = await pixelAt(output, 27, 100, 120);
    assert.ok((beforeRed ?? 255) < 20, 'layer is hidden before interval');
    assert.ok((afterRed ?? 255) < 20, 'layer is hidden at interval end');
    const rendered = await probe.probe(output);
    assert.equal(
      rendered.streams.filter((stream) => stream.kind === 'audio').length,
      1,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('repeats a full-canvas chromakey banner with advancing frames until output ends', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-loop-banner-'));
  const source = join(directory, 'source.mp4');
  const banner = join(directory, 'banner.mp4');
  const output = join(directory, 'output.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  const generate = (input: string, duration: string, path: string) =>
    executor.run([
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      input,
      '-t',
      duration,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      path,
    ]);
  try {
    await generate('color=black:size=180x320:rate=30', '1.2', source);
    await generate(
      "color=lime:size=90x160:rate=30,drawbox=w=iw:h=ih/4:color=red:t=fill,drawbox=w=iw:h=ih/4:color=blue:t=fill:enable='gte(t,0.2)'",
      '0.4',
      banner,
    );
    await new FfmpegClipRenderer(executor, probe).render({
      inputPath: source,
      outputPath: output,
      startMs: 0,
      endMs: 1200,
      profile: 'vertical-360-preview',
      banner: {
        inputPath: banner,
        streamIndex: 0,
        interval: { startMs: 0, endMs: 1200 },
        rect: { x: 0, y: 0, width: 1080, height: 1920 },
        video: {
          startMs: 0,
          key: { color: '00ff00', similarity: 0.2, blend: 0 },
          loop: true,
        },
      },
    });
    for (const [frame, redFrame] of [
      [3, true],
      [9, false],
      [15, true],
      [21, false],
      [27, true],
      [33, false],
    ] as const) {
      const [red, , blue] = await pixelAt(output, frame, 10, 10);
      assert.ok(
        (redFrame ? red : blue) > 160,
        `banner colors at frame ${frame}`,
      );
    }
    const keyedPixel = await pixelAt(output, 15, 180, 400);
    assert.ok(keyedPixel.every((value) => value < 30));
    const rendered = await probe.probe(output);
    assert.ok(Math.abs((rendered.durationMs ?? 0) - 1200) <= 35);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects a short banner video before creating temporary output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-short-banner-'));
  const source = join(directory, 'source.mp4');
  const banner = join(directory, 'banner.mp4');
  const output = join(directory, 'not-created', 'output.mp4');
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
      '-t',
      '0.5',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      source,
    ]);
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=green:size=160x90:rate=30',
      '-t',
      '0.3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      banner,
    ]);
    await assert.rejects(
      new FfmpegClipRenderer(executor, probe).render({
        inputPath: source,
        outputPath: output,
        startMs: 0,
        endMs: 500,
        banner: {
          inputPath: banner,
          streamIndex: 0,
          interval: { startMs: 0, endMs: 500 },
          rect: { x: 0, y: 0, width: 1080, height: 1920 },
          video: {
            startMs: 200,
            key: { color: '00ff00', similarity: 0.2, blend: 0 },
          },
        },
      }),
      /BANNER_VIDEO_TOO_SHORT/,
    );
    await assert.rejects(access(join(directory, 'not-created')), {
      code: 'ENOENT',
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
