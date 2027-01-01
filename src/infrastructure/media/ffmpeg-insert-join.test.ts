import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildInsertMap,
  retimeInsertMap,
} from '../../modules/clips/composition/insert-timing.js';
import {
  RENDER_PROFILES,
  type RenderRequest,
} from '../../modules/clips/render/clip-renderer.js';
import type {
  MediaStreamSummary,
  NormalizedMediaProbe,
} from '../../modules/sources/media-probe.js';
import { FfmpegClipRenderer } from './ffmpeg-clip-renderer.js';
import { FfmpegExecutor } from './ffmpeg-executor.js';
import { buildInsertJoinPlan } from './ffmpeg-insert-join.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';

const video: MediaStreamSummary = {
  index: 0,
  kind: 'video',
  codec: 'h264',
  startTimeMs: 0,
  durationMs: 5000,
  width: 320,
  height: 180,
  frameRate: 30,
  averageFrameRate: 30,
  variableFrameRate: false,
  sampleAspectRatio: '1:1',
  displayAspectRatio: '16:9',
  rotationDegrees: 0,
  channels: null,
  sampleRate: null,
  attachedPicture: false,
};
const audio: MediaStreamSummary = {
  ...video,
  index: 1,
  kind: 'audio',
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
};
const probe: NormalizedMediaProbe = {
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationMs: 5000,
  startTimeMs: 0,
  sizeBytes: 1,
  bitRate: null,
  streams: [video, audio],
};

function renderRequest(
  inputPath: string,
  insertionPath: string,
  options: {
    startMs?: number;
    endMs?: number;
    insertStartMs?: number;
    insertEndMs?: number;
    cutMs?: number;
    audio?: 'source' | 'silence';
  } = {},
): RenderRequest {
  const startMs = options.startMs ?? 100;
  const endMs = options.endMs ?? 4300;
  const insertStartMs = options.insertStartMs ?? 101;
  const insertEndMs = options.insertEndMs ?? 2100;
  const cutMs = options.cutMs ?? 2000;
  const map = buildInsertMap(
    { artifactId: 'main', startMs, endMs, punchlineMs: cutMs + 200 },
    {
      artifactId: inputPath === insertionPath ? 'main' : 'ad',
      startMs: insertStartMs,
      endMs: insertEndMs,
      leadMs: 200,
    },
  );
  return {
    inputPath,
    outputPath: '/tmp/clipflow-insert-output.mp4',
    startMs,
    endMs,
    profile: 'vertical-360-preview',
    insertion: {
      inputPath: insertionPath,
      streamIndex: 0,
      audio: options.audio ?? 'source',
      map,
    },
  };
}

test('builds one global frame target and separate exact-sample audio joins', () => {
  const request = renderRequest('/tmp/main.mp4', '/tmp/ad.mp4');
  const plan = buildInsertJoinPlan(
    request,
    probe,
    probe,
    RENDER_PROFILES['vertical-360-preview'],
    'captions.ass',
  );

  assert.equal(plan.outputFrames, 186);
  assert.equal(plan.entryFrame, 57);
  assert.equal(plan.exitFrame, 117);
  assert.deepEqual(plan.outputBoundaries, [0, 57, 117, 186]);
  assert.match(
    plan.filterComplex,
    /split=2\[mainBeforeSource\]\[mainAfterSource\]/,
  );
  assert.match(plan.filterComplex, /trim=start_frame=3:end_frame=60/);
  assert.match(plan.filterComplex, /trim=start_frame=60:end_frame=129/);
  assert.match(plan.filterComplex, /tpad=stop_mode=clone:stop=1/);
  assert.match(plan.filterComplex, /atrim=start_sample=4800:end_sample=96000/);
  assert.match(plan.filterComplex, /atrim=start_sample=4848:end_sample=100800/);
  assert.match(plan.filterComplex, /apad=whole_len=95952/);
  assert.match(plan.filterComplex, /concat=n=3:v=1:a=0/);
  assert.match(plan.filterComplex, /concat=n=3:v=0:a=1/);
  assert.match(
    plan.filterComplex,
    /\[videoJoined\]ass=captions\.ass,format=yuv420p\[v\]/,
  );
  assert.ok(
    plan.filterComplex.indexOf('trim=start_frame=3:end_frame=60') <
      plan.filterComplex.indexOf('scale=360:640'),
    'spatial scaling is applied after trimming selected frames',
  );
});

test('applies a file background to each insertion segment before concatenation', () => {
  const request = renderRequest('/tmp/main.mp4', '/tmp/ad.mp4');
  const layout = {
    kind: 'contain' as const,
    centerX: 0.5,
    centerY: 0.5,
    widthByWidth: 0.82,
    heightByHeight: 0.82,
    background: {
      kind: 'video' as const,
      artifactId: 'background',
      sha256: 'a'.repeat(64),
      fit: 'cover' as const,
      focusX: 0.5,
      focusY: 0.5,
      startMs: 250,
      loop: true,
    },
  };
  const plan = buildInsertJoinPlan(
    { ...request, layout },
    probe,
    probe,
    RENDER_PROFILES['vertical-360-preview'],
    undefined,
    {
      layout,
      background: {
        inputPath: '/tmp/background.mp4',
        streamIndex: 0,
        kind: 'video',
        fit: 'cover',
        focusX: 0.5,
        focusY: 0.5,
        startMs: 250,
        loop: true,
      },
      backgroundInputIndex: 2,
      backgroundStream: video,
    },
  );

  assert.match(plan.filterComplex, /\[2:0\]scale=.*trim=start=0\.25/s);
  assert.match(plan.filterComplex, /split=3\[backgroundSource0\]/);
  assert.match(
    plan.filterComplex,
    /\[background0\]\[mainBeforeForeground\]overlay=/,
  );
  assert.match(
    plan.filterComplex,
    /\[background1\]\[insertVideoForeground\]overlay=/,
  );
  assert.match(
    plan.filterComplex,
    /\[background2\]\[mainAfterForeground\]overlay=/,
  );
  assert.ok(
    plan.filterComplex.indexOf('[2:0]scale=') <
      plan.filterComplex.indexOf('[videoConcat]'),
  );
});

test('decodes an earlier range independently and rejects a zero-frame span', () => {
  const internal = renderRequest('/tmp/main.mp4', '/tmp/main.mp4', {
    startMs: 0,
    endMs: 3000,
    insertStartMs: 500,
    insertEndMs: 1000,
    cutMs: 1500,
  });
  const plan = buildInsertJoinPlan(
    internal,
    probe,
    probe,
    RENDER_PROFILES['vertical-360-preview'],
  );
  assert.match(plan.filterComplex, /\[1:0\]setpts=PTS-STARTPTS,fps=30/);
  assert.match(
    plan.filterComplex,
    /split=2\[mainBeforeSource\]\[mainAfterSource\]/,
  );
  assert.match(
    plan.filterComplex,
    /asplit=2\[mainBeforeAudioSource\]\[mainAfterAudioSource\]/,
  );

  const muted = renderRequest('/tmp/main.mp4', '/tmp/ad.mp4', {
    audio: 'silence',
  });
  const mutedPlan = buildInsertJoinPlan(
    muted,
    probe,
    { ...probe, streams: [video] },
    RENDER_PROFILES['vertical-360-preview'],
  );
  assert.match(mutedPlan.filterComplex, /anullsrc=r=48000:cl=stereo/);
  assert.doesNotMatch(mutedPlan.filterComplex, /\[1:1\]/);

  const tooShort = renderRequest('/tmp/main.mp4', '/tmp/ad.mp4', {
    startMs: 0,
    endMs: 1000,
    insertStartMs: 10,
    insertEndMs: 20,
    cutMs: 500,
  });
  assert.throws(
    () =>
      buildInsertJoinPlan(
        tooShort,
        probe,
        probe,
        RENDER_PROFILES['vertical-360-preview'],
      ),
    /INVALID_INSERTION: frameRange/,
  );
});

async function zeroCrossingFrequency(
  executor: FfmpegExecutor,
  filename: string,
  startSeconds: number,
): Promise<{ frequency: number; rms: number }> {
  const result = await executor.run([
    '-hide_banner',
    '-nostdin',
    '-ss',
    String(startSeconds),
    '-i',
    filename,
    '-t',
    '0.12',
    '-vn',
    '-ac',
    '1',
    '-ar',
    '48000',
    '-f',
    's16le',
    'pipe:1',
  ]);
  const samples = new Int16Array(
    result.stdout.buffer,
    result.stdout.byteOffset,
    Math.floor(result.stdout.byteLength / 2),
  );
  let crossings = 0;
  let squared = 0;
  for (let index = 1; index < samples.length; index += 1) {
    if ((samples[index - 1] ?? 0) <= 0 && (samples[index] ?? 0) > 0)
      crossings += 1;
    squared += (samples[index] ?? 0) ** 2;
  }
  return {
    frequency: crossings / (samples.length / 48000),
    rms: Math.sqrt(squared / Math.max(1, samples.length)),
  };
}

async function framePixels(
  executor: FfmpegExecutor,
  filename: string,
): Promise<Buffer> {
  const result = await executor.run([
    '-hide_banner',
    '-nostdin',
    '-i',
    filename,
    '-vf',
    'format=gray,crop=1:1:180:320',
    '-f',
    'rawvideo',
    'pipe:1',
  ]);
  return result.stdout;
}

test('renders external source audio, pads its short tail, and preserves both main frame runs', {
  timeout: 60_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-insert-join-'));
  const mainPath = join(directory, 'main.mp4');
  const insertPath = join(directory, 'insert.mp4');
  const outputPath = join(directory, 'output.mp4');
  const executor = new FfmpegExecutor();
  const probeService = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      "color=black:size=64x64:rate=30:duration=4,geq=lum='40+mod(N*2,160)':cb=128:cr=128",
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=660:sample_rate=48000:duration=2',
      '-filter_complex',
      '[1:a][2:a]concat=n=2:v=0:a=1[mainAudio]',
      '-map',
      '0:v:0',
      '-map',
      '[mainAudio]',
      '-t',
      '4',
      '-c:v',
      'libx264',
      '-crf',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '2',
      mainPath,
    ]);
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=red:size=80x80:rate=30:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000:duration=1',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-crf',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '2',
      insertPath,
    ]);
    const insertProbe = await probeService.probe(insertPath);
    const insertVideo = insertProbe.streams.find(
      (stream) => stream.kind === 'video',
    );
    assert.ok(insertVideo);
    const map = buildInsertMap(
      { artifactId: 'main', startMs: 0, endMs: 4000, punchlineMs: 2000 },
      { artifactId: 'ad', startMs: 0, endMs: 2000, leadMs: 0 },
    );
    await new FfmpegClipRenderer(executor, probeService).render({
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
      },
    });

    const outputProbe = await probeService.probe(outputPath);
    assert.equal(
      outputProbe.streams.find((stream) => stream.kind === 'video')?.frameRate,
      30,
    );
    assert.ok(Math.abs((outputProbe.durationMs ?? 0) - 6000) <= 50);
    const audioDuration = outputProbe.streams.find(
      (stream) => stream.kind === 'audio',
    )?.durationMs;
    assert.ok(audioDuration != null);
    assert.ok(Math.abs(audioDuration - 6000) <= Math.ceil(1000 / 30));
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
    const frameLines = frameCrc.stdout
      .toString('utf8')
      .split(/\r?\n/)
      .filter((line) => /^\d+,\s*\d+,\s*\d+/.test(line));
    assert.equal(frameLines.length, 180);

    const pixels = await framePixels(executor, outputPath);
    assert.equal(pixels.length, 180);
    for (let frame = 0; frame < 60; frame += 1) {
      const expected = ((40 + ((frame * 2) % 160) - 16) * 255) / 219;
      assert.ok(
        Math.abs((pixels[frame] ?? 0) - expected) <= 8,
        `main frame ${frame} is preserved: actual=${pixels[frame]} expected=${expected}`,
      );
    }
    for (let frame = 60; frame < 120; frame += 1) {
      assert.ok(
        (pixels[frame] ?? 0) < 120,
        'insert segment occupies its mapped interval',
      );
    }
    for (let frame = 0; frame < 60; frame += 1) {
      const sourceFrame = frame + 60;
      const expected = ((40 + ((sourceFrame * 2) % 160) - 16) * 255) / 219;
      assert.ok(
        Math.abs((pixels[frame + 120] ?? 0) - expected) <= 8,
        `main frame ${sourceFrame} resumes exactly once`,
      );
    }

    const firstMain = await zeroCrossingFrequency(executor, outputPath, 0.5);
    const insertTone = await zeroCrossingFrequency(executor, outputPath, 2.4);
    const insertTail = await zeroCrossingFrequency(executor, outputPath, 3.5);
    const resumedMain = await zeroCrossingFrequency(executor, outputPath, 4.5);
    assert.ok(Math.abs(firstMain.frequency - 440) < 80);
    assert.ok(Math.abs(insertTone.frequency - 880) < 100);
    assert.ok(
      insertTail.rms < 1000,
      'short insert audio is padded with silence',
    );
    assert.ok(Math.abs(resumedMain.frequency - 660) < 90);

    for (const playback of [
      { speed: 0.95, pitchSemitones: 1 },
      { speed: 1.05, pitchSemitones: -0.6, audioProfile: 'room-v1' },
    ] as const) {
      const retimedMap = retimeInsertMap(map, playback.speed);
      const retimedOutput = join(directory, `retimed-${playback.speed}.mp4`);
      const timing = await new FfmpegClipRenderer(
        executor,
        probeService,
      ).render({
        inputPath: mainPath,
        outputPath: retimedOutput,
        startMs: 0,
        endMs: 4000,
        profile: 'vertical-360-preview',
        insertion: {
          inputPath: insertPath,
          streamIndex: insertVideo.index,
          audio: 'source',
          map: retimedMap,
        },
        playback,
      });
      const observed = await probeService.probe(retimedOutput);
      const inserted = retimedMap.spans[1];
      assert.ok(timing);
      assert.equal(
        timing.entryFrame,
        Math.ceil((inserted.outputStartMs * 30) / 1000),
      );
      assert.equal(
        timing.exitFrame,
        Math.ceil((inserted.outputEndMs * 30) / 1000),
      );
      assert.equal(
        timing.outputFrames,
        Math.ceil((retimedMap.outputDurationMs * 30) / 1000),
      );
      assert.ok(
        Math.abs((observed.durationMs ?? 0) - retimedMap.outputDurationMs) <=
          34,
      );
      const before = await zeroCrossingFrequency(executor, retimedOutput, 0.5);
      const ad = await zeroCrossingFrequency(
        executor,
        retimedOutput,
        inserted.outputStartMs / 1000 + 0.4,
      );
      const after = await zeroCrossingFrequency(
        executor,
        retimedOutput,
        inserted.outputEndMs / 1000 + 0.4,
      );
      const pitchRatio = 2 ** (playback.pitchSemitones / 12);
      assert.ok(
        Math.abs(before.frequency - 440 * pitchRatio) < 14,
        JSON.stringify(before),
      );
      assert.ok(Math.abs(ad.frequency - 880) < 14, JSON.stringify(ad));
      assert.ok(
        Math.abs(after.frequency - 660 * pitchRatio) < 14,
        JSON.stringify(after),
      );
    }

    const internalOutputPath = join(directory, 'internal-output.mp4');
    const internalMap = buildInsertMap(
      { artifactId: 'main', startMs: 0, endMs: 4000, punchlineMs: 2000 },
      { artifactId: 'main', startMs: 500, endMs: 1500, leadMs: 0 },
    );
    await new FfmpegClipRenderer(executor, probeService).render({
      inputPath: mainPath,
      outputPath: internalOutputPath,
      startMs: 0,
      endMs: 4000,
      profile: 'vertical-360-preview',
      insertion: {
        inputPath: mainPath,
        streamIndex: 0,
        audio: 'source',
        map: internalMap,
      },
    });
    const internalCrc = await executor.run([
      '-hide_banner',
      '-nostdin',
      '-i',
      internalOutputPath,
      '-map',
      '0:v:0',
      '-f',
      'framecrc',
      'pipe:1',
    ]);
    assert.equal(
      internalCrc.stdout
        .toString('utf8')
        .split(/\r?\n/)
        .filter((line) => /^\d+,\s*\d+,\s*\d+/.test(line)).length,
      150,
    );
    const internalInsertTone = await zeroCrossingFrequency(
      executor,
      internalOutputPath,
      2.4,
    );
    const internalResumeTone = await zeroCrossingFrequency(
      executor,
      internalOutputPath,
      4.2,
    );
    assert.ok(Math.abs(internalInsertTone.frequency - 440) < 80);
    assert.ok(Math.abs(internalResumeTone.frequency - 660) < 90);

    const oneFrameOutput = join(directory, 'one-frame-segments.mp4');
    const oneFrameMap = buildInsertMap(
      { artifactId: 'main', startMs: 0, endMs: 100, punchlineMs: 33 },
      { artifactId: 'ad', startMs: 0, endMs: 33, leadMs: 0 },
    );
    await new FfmpegClipRenderer(executor, probeService).render({
      inputPath: mainPath,
      outputPath: oneFrameOutput,
      startMs: 0,
      endMs: 100,
      profile: 'vertical-360-preview',
      insertion: {
        inputPath: insertPath,
        streamIndex: insertVideo.index,
        audio: 'silence',
        map: oneFrameMap,
      },
    });
    const oneFrameCrc = await executor.run([
      '-hide_banner',
      '-nostdin',
      '-i',
      oneFrameOutput,
      '-map',
      '0:v:0',
      '-f',
      'framecrc',
      'pipe:1',
    ]);
    assert.equal(
      oneFrameCrc.stdout
        .toString('utf8')
        .split(/\r?\n/)
        .filter((line) => /^\d+,\s*\d+,\s*\d+/.test(line)).length,
      4,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
