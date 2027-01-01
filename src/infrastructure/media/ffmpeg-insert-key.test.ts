import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildInsertMap } from '../../modules/clips/composition/insert-timing.js';
import {
  RENDER_PROFILES,
  type RenderRequest,
} from '../../modules/clips/render/clip-renderer.js';
import type { MediaStreamSummary } from '../../modules/sources/media-probe.js';
import { FfmpegExecutor } from './ffmpeg-executor.js';
import { buildInsertJoinPlan } from './ffmpeg-insert-join.js';
import { buildInsertKeyLayerFilter } from './ffmpeg-insert-key.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';

const videoStream: MediaStreamSummary = {
  index: 0,
  kind: 'video',
  codec: 'h264',
  startTimeMs: 0,
  durationMs: 2000,
  width: 80,
  height: 80,
  frameRate: 30,
  averageFrameRate: 30,
  variableFrameRate: false,
  sampleAspectRatio: '1:1',
  displayAspectRatio: '1:1',
  rotationDegrees: 0,
  channels: null,
  sampleRate: null,
  attachedPicture: false,
};

async function pixelAt(
  executor: FfmpegExecutor,
  path: string,
  frame: number,
  x: number,
  y: number,
): Promise<[number, number, number]> {
  const result = await executor.run([
    '-hide_banner',
    '-nostdin',
    '-i',
    path,
    '-vf',
    `select=eq(n\\,${frame}),format=rgb24,crop=1:1:${x}:${y}`,
    '-frames:v',
    '1',
    '-f',
    'rawvideo',
    'pipe:1',
  ]);
  assert.equal(result.stdout.length, 3, result.stderr.toString());
  return [result.stdout[0] ?? 0, result.stdout[1] ?? 0, result.stdout[2] ?? 0];
}

test('maps tiny profile rectangles without forcing even dimensions', () => {
  const layer = buildInsertKeyLayerFilter(
    'insertCfr',
    videoStream,
    RENDER_PROFILES['vertical-360-preview'],
    {
      rect: { x: 0, y: 0, width: 1, height: 1 },
      key: { color: '00ff00', similarity: 0.14, blend: 0 },
    },
  );
  assert.deepEqual(layer.rect, { x: 0, y: 0, width: 1, height: 1 });
  assert.match(layer.filter, /colorkey=0x00ff00:0\.14:0/);
  assert.match(layer.filter, /scale=1:1:force_original_aspect_ratio=decrease/);
  assert.match(layer.filter, /color=black@0/);
  assert.match(layer.filter, /format=yuva444p\[insertKey\]$/);
});

test('keys only the insert over a frozen base frame and resumes the main video', {
  timeout: 60_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-insert-key-'));
  const mainPath = join(directory, 'main.mp4');
  const insertPath = join(directory, 'insert.mp4');
  const outputPath = join(directory, 'keyed-output.mp4');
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
      'color=blue:size=64x64:rate=30:duration=2,drawbox=x=16:y=0:w=2:h=64:color=white:t=fill',
      '-f',
      'lavfi',
      '-i',
      'color=yellow:size=64x64:rate=30:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=4',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0[mainVideo]',
      '-map',
      '[mainVideo]',
      '-map',
      '2:a',
      '-c:v',
      'libx264',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-t',
      '4',
      mainPath,
    ]);
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x00ff00:size=80x80:rate=30:duration=2,drawbox=x=30:y=30:w=20:h=20:color=red:t=fill',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000:duration=2',
      '-c:v',
      'libx264',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      insertPath,
    ]);
    const insertProbe = await probe.probe(insertPath);
    const insertVideo = insertProbe.streams.find(
      (stream) => stream.kind === 'video' && !stream.attachedPicture,
    );
    assert.ok(insertVideo);
    const map = buildInsertMap(
      { artifactId: 'main', startMs: 0, endMs: 4000, punchlineMs: 2000 },
      { artifactId: 'ad', startMs: 0, endMs: 2000, leadMs: 0 },
    );
    const request: RenderRequest = {
      inputPath: mainPath,
      outputPath,
      startMs: 0,
      endMs: 4000,
      profile: 'vertical-360-preview',
      insertion: {
        inputPath: insertPath,
        streamIndex: insertVideo.index,
        audio: 'source',
        map,
        freezeBlur: 36,
        chromaKey: {
          rect: { x: 0, y: 420, width: 1080, height: 1080 },
          key: { color: '00ff00', similarity: 0.14, blend: 0 },
        },
      },
    };
    const mainProbe = await probe.probe(mainPath);
    const plan = buildInsertJoinPlan(
      request,
      mainProbe,
      insertProbe,
      RENDER_PROFILES['vertical-360-preview'],
    );
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-noautorotate',
      '-threads',
      '2',
      '-i',
      mainPath,
      '-noautorotate',
      '-threads',
      '2',
      '-i',
      insertPath,
      '-filter_threads',
      '2',
      '-filter_complex_threads',
      '2',
      '-filter_complex',
      plan.filterComplex,
      '-map',
      '[v]',
      '-map',
      '[a]',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-threads',
      '2',
      '-b:v',
      '900k',
      '-pix_fmt',
      'yuv420p',
      '-r',
      '30',
      '-frames:v',
      String(plan.outputFrames),
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      outputPath,
    ]);

    const frameCrc = await executor.run([
      '-hide_banner',
      '-nostdin',
      '-i',
      outputPath,
      '-map',
      '0:v:0',
      '-f',
      'framecrc',
      'pipe:1',
    ]);
    assert.equal(
      frameCrc.stdout
        .toString('utf8')
        .split(/\r?\n/)
        .filter((line) => /^\d+,\s*\d+,\s*\d+/.test(line)).length,
      180,
    );

    const before = await pixelAt(executor, outputPath, 30, 20, 160);
    const transparentGreen = await pixelAt(executor, outputPath, 75, 20, 160);
    const redArtwork = await pixelAt(executor, outputPath, 75, 180, 320);
    const resumed = await pixelAt(executor, outputPath, 135, 20, 160);
    const stripe = await pixelAt(executor, outputPath, 30, 94, 160);
    const blurredStripe = await pixelAt(executor, outputPath, 75, 94, 160);
    assert.ok(
      stripe[0] > 170 && blurredStripe[0] < stripe[0] - 50,
      `only the frozen background loses the sharp stripe: before=${stripe}, during=${blurredStripe}`,
    );
    assert.ok(
      before[2] > 170 && before[0] < 80,
      `blue before insert: ${before}`,
    );
    assert.ok(
      transparentGreen[2] > 150 &&
        transparentGreen[0] < 100 &&
        transparentGreen[1] < 110,
      `green is transparent over the frozen blue frame: ${transparentGreen}`,
    );
    assert.ok(
      redArtwork[0] > 130 && redArtwork[1] < 120 && redArtwork[2] < 120,
      `non-keyed red artwork remains visible: ${redArtwork}`,
    );
    assert.ok(
      resumed[0] > 130 && resumed[1] > 130 && resumed[2] < 100,
      `main video resumes on its post-insert yellow frame: ${resumed}`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
