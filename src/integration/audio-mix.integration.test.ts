import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AudioMixExecutor } from '../infrastructure/media/audio-mix-executor.js';
import { runBoundedProcess } from '../infrastructure/process/bounded-process.js';

const enabled = process.env.TEST_AUDIO_MIX_FFMPEG === '1';
const ffmpeg = process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg';

const idleSource = {
  gainDb: 0,
  normalize: false,
  levelChanges: [],
  muteIntervals: [],
  fades: [],
};

async function run(args: readonly string[]): Promise<void> {
  const result = await runBoundedProcess(ffmpeg, args, {
    timeoutMs: 120_000,
    maxStdoutBytes: 1024 * 1024,
    maxStderrBytes: 1024 * 1024,
  });
  assert.equal(result.code, 0, result.stderr);
}

function toneExpression(frequency: number, amplitude: number): string {
  return `aevalsrc=${amplitude}*sin(2*PI*${frequency}*t):s=48000:d=2`;
}

async function generateSource(path: string, amplitude = 0.3): Promise<void> {
  await run([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=64x64:rate=25:duration=2',
    '-f',
    'lavfi',
    '-i',
    toneExpression(440, amplitude),
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-shortest',
    '-movflags',
    '+faststart',
    path,
  ]);
}

async function generateMusic(
  path: string,
  frequency: number,
  durationMs: number,
  amplitude = 0.3,
): Promise<void> {
  await run([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `aevalsrc=${amplitude}*sin(2*PI*${frequency}*t):s=48000:d=${durationMs / 1000}`,
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    path,
  ]);
}

// Segment mean level via volumedetect. Digital silence yields -Infinity because
// volumedetect prints "-inf dB" instead of a finite number.
async function segmentMeanDb(
  path: string,
  startMs: number,
  durationMs: number,
): Promise<number> {
  let diagnostics = '';
  const result = await runBoundedProcess(
    ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-i',
      path,
      '-ss',
      String(startMs / 1000),
      '-t',
      String(durationMs / 1000),
      '-af',
      'volumedetect',
      '-f',
      'null',
      '-',
    ],
    {
      timeoutMs: 60_000,
      maxStdoutBytes: 1024 * 1024,
      maxStderrBytes: 1024 * 1024,
      onStderr: (chunk) => {
        diagnostics += chunk.toString('utf8');
      },
    },
  );
  assert.equal(result.code, 0, result.stderr);
  const match = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(diagnostics);
  return match ? Number(match[1]) : Number.NEGATIVE_INFINITY;
}

async function withTempDirectory<T>(
  run: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-audio-mix-int-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('mixes speech and music through offset, loop, gain and ducking', {
  skip: !enabled,
}, async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, 'source.mp4');
    const music = join(directory, 'music.m4a');
    const output = join(directory, 'mix.wav');
    await generateSource(source);
    await generateMusic(music, 880, 500);
    const before = createHash('sha256')
      .update(await readFile(source))
      .digest('hex');
    const sha256 = createHash('sha256')
      .update(await readFile(music))
      .digest('hex');
    const report = await new AudioMixExecutor().execute({
      source: { inputPath: source, startMs: 0, endMs: 2000 },
      outputPath: output,
      musicPath: music,
      spec: {
        source: { ...idleSource, gainDb: -3, normalize: true },
        music: {
          artifactId: 'music-1',
          sha256,
          offsetMs: 400,
          loop: true,
          gainDb: -8,
          ducking: {
            thresholdDb: -25,
            ratio: 4,
            attackMs: 20,
            releaseMs: 300,
            reductionDb: 10,
          },
        },
      },
    });
    assert.equal(report.passed, true, JSON.stringify(report.findings));
    assert.ok(
      report.observedDurationMs !== null &&
        Math.abs(report.observedDurationMs - 2000) <= 100,
      `duration=${report.observedDurationMs}`,
    );
    assert.equal(report.silent, false);
    assert.ok(
      !report.findings.some((finding) => finding.code === 'PEAK_OVERLOAD'),
    );
    const after = createHash('sha256')
      .update(await readFile(source))
      .digest('hex');
    assert.equal(after, before);
  });
});

test('pauses and resumes music at the same sample across an insertion', {
  skip: !enabled,
}, async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, 'source.mp4');
    const musicPath = join(directory, 'music.m4a');
    await generateSource(source, 0);
    await generateMusic(musicPath, 883, 1000);
    const sha256 = createHash('sha256')
      .update(await readFile(musicPath))
      .digest('hex');
    const musicPause = { startMs: 713, endMs: 1216 };
    const pauseMs = musicPause.endMs - musicPause.startMs;
    const mixer = new AudioMixExecutor();
    const bytesPerMs = 48 * 2 * 2;
    const before = musicPause.startMs * bytesPerMs;
    const after = musicPause.endMs * bytesPerMs;

    for (const loop of [false, true]) {
      const spec = {
        source: idleSource,
        music: {
          artifactId: 'music-1',
          sha256,
          offsetMs: 179,
          loop,
          gainDb: 0,
          ducking: loop
            ? {
                thresholdDb: -25,
                ratio: 4,
                attackMs: 20,
                releaseMs: 300,
                reductionDb: 10,
              }
            : null,
        },
      };
      const renderPcm = async (paused: boolean) => {
        const endMs = paused ? 2000 : 2000 - pauseMs;
        const outputPath = join(directory, `mix-${loop}-${paused}.wav`);
        const report = await mixer.execute({
          source: { inputPath: source, startMs: 0, endMs },
          outputPath,
          musicPath,
          spec,
          ...(paused ? { musicPause } : {}),
        });
        assert.equal(report.passed, true, JSON.stringify(report.findings));
        const result = await runBoundedProcess(
          ffmpeg,
          ['-v', 'error', '-i', outputPath, '-f', 's16le', 'pipe:1'],
          { timeoutMs: 10_000, maxStdoutBytes: 400_000, maxStderrBytes: 8192 },
        );
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stdout.length, endMs * bytesPerMs);
        return result.stdout;
      };
      const continuous = await renderPcm(false);
      const paused = await renderPcm(true);
      assert.deepEqual(
        paused.subarray(0, before),
        continuous.subarray(0, before),
      );
      assert.deepEqual(
        paused.subarray(before, after),
        Buffer.alloc(pauseMs * bytesPerMs),
      );
      assert.deepEqual(paused.subarray(after), continuous.subarray(before));
      assert.ok(
        paused
          .subarray(after, after + 100 * bytesPerMs)
          .some((byte) => byte !== 0),
      );
    }
  });
});

test('applies a mute interval and flags a fully silent mix', {
  skip: !enabled,
}, async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, 'source.mp4');
    await generateSource(source);
    const partial = join(directory, 'partial.wav');
    const partialReport = await new AudioMixExecutor().execute({
      source: { inputPath: source, startMs: 0, endMs: 2000 },
      outputPath: partial,
      spec: {
        source: {
          ...idleSource,
          muteIntervals: [{ startMs: 0, endMs: 600 }],
        },
        music: null,
      },
    });
    assert.equal(partialReport.passed, true);
    const muted = await segmentMeanDb(partial, 150, 200);
    const audible = await segmentMeanDb(partial, 1000, 400);
    assert.ok(muted === Number.NEGATIVE_INFINITY || muted < -80, `${muted}`);
    assert.ok(audible > -40, `${audible}`);

    const silent = join(directory, 'silent.wav');
    const silentReport = await new AudioMixExecutor().execute({
      source: { inputPath: source, startMs: 0, endMs: 2000 },
      outputPath: silent,
      spec: {
        source: {
          ...idleSource,
          muteIntervals: [{ startMs: 0, endMs: 2000 }],
        },
        music: null,
      },
    });
    assert.equal(silentReport.silent, true);
    assert.equal(silentReport.passed, false);
    assert.ok(
      silentReport.findings.some(
        (finding) => finding.code === 'UNEXPECTED_SILENCE',
      ),
    );
  });
});

test('applies a fade-in and detects overload on a loud mix', {
  skip: !enabled,
}, async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, 'source.mp4');
    await generateSource(source);
    const faded = join(directory, 'faded.wav');
    await new AudioMixExecutor().execute({
      source: { inputPath: source, startMs: 0, endMs: 2000 },
      outputPath: faded,
      spec: {
        source: {
          ...idleSource,
          fades: [{ startMs: 0, endMs: 1000, direction: 'in' }],
        },
        music: null,
      },
    });
    const early = await segmentMeanDb(faded, 0, 150);
    const late = await segmentMeanDb(faded, 1300, 400);
    assert.ok(late - early > 10, `early=${early} late=${late}`);

    const loud = join(directory, 'loud.wav');
    const loudReport = await new AudioMixExecutor().execute({
      source: { inputPath: source, startMs: 0, endMs: 2000 },
      outputPath: loud,
      spec: { source: { ...idleSource, gainDb: 12 }, music: null },
    });
    assert.equal(loudReport.passed, true);
    assert.ok(
      loudReport.findings.some((finding) => finding.code === 'PEAK_OVERLOAD'),
      JSON.stringify(loudReport.findings),
    );
  });
});

test('ducks music under the main track', { skip: !enabled }, async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, 'source.mp4');
    const music = join(directory, 'music.m4a');
    await generateSource(source);
    await generateMusic(music, 880, 2000);
    const sha256 = createHash('sha256')
      .update(await readFile(music))
      .digest('hex');
    const musicSpec = {
      artifactId: 'music-1',
      sha256,
      offsetMs: 0,
      loop: false,
      gainDb: 0,
    };
    const plain = join(directory, 'plain.wav');
    await new AudioMixExecutor().execute({
      source: { inputPath: source, startMs: 0, endMs: 2000 },
      outputPath: plain,
      musicPath: music,
      spec: { source: idleSource, music: { ...musicSpec, ducking: null } },
    });
    const ducked = join(directory, 'ducked.wav');
    await new AudioMixExecutor().execute({
      source: { inputPath: source, startMs: 0, endMs: 2000 },
      outputPath: ducked,
      musicPath: music,
      spec: {
        source: idleSource,
        music: {
          ...musicSpec,
          ducking: {
            thresholdDb: -25,
            ratio: 8,
            attackMs: 20,
            releaseMs: 200,
            reductionDb: 15,
          },
        },
      },
    });
    const plainMean = await segmentMeanDb(plain, 500, 1000);
    const duckedMean = await segmentMeanDb(ducked, 500, 1000);
    assert.ok(
      plainMean - duckedMean > 0.5,
      `plain=${plainMean} ducked=${duckedMean}`,
    );
  });
});
