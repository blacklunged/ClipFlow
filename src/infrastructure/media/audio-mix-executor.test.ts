import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  type AudioMixSpec,
  validateAudioMixSpec,
} from '../../modules/catalog/audio-mix.js';
import type {
  MediaProbe,
  NormalizedMediaProbe,
} from '../../modules/sources/media-probe.js';
import {
  AudioMixError,
  AudioMixExecutor,
  buildAudioMixGraph,
  type FfmpegRunner,
} from './audio-mix-executor.js';

function makeSpec(input: unknown): AudioMixSpec {
  return validateAudioMixSpec(input);
}

const idleSource = {
  gainDb: 0,
  normalize: false,
  levelChanges: [],
  muteIntervals: [],
  fades: [],
};

function audioProbe(durationMs: number): NormalizedMediaProbe {
  return {
    formatName: 'wav',
    durationMs,
    startTimeMs: 0,
    sizeBytes: 1024,
    bitRate: null,
    streams: [
      {
        index: 0,
        kind: 'audio',
        codec: 'pcm_s16le',
        startTimeMs: 0,
        durationMs,
        width: null,
        height: null,
        frameRate: null,
        averageFrameRate: null,
        variableFrameRate: false,
        sampleAspectRatio: null,
        displayAspectRatio: null,
        rotationDegrees: null,
        channels: 2,
        sampleRate: 48000,
        attachedPicture: false,
      },
    ],
  };
}

class FakeRunner implements FfmpegRunner {
  readonly calls: string[][] = [];
  peakDb = '-13.0';
  meanDb = '-13.0';

  async run(
    args: readonly string[],
    options?: { onStderr?: (chunk: Buffer) => void },
  ): Promise<unknown> {
    this.calls.push([...args]);
    if (args.includes('volumedetect')) {
      options?.onStderr?.(
        Buffer.from(
          `mean_volume: ${this.meanDb} dB\nmax_volume: ${this.peakDb} dB\n`,
        ),
      );
      return {};
    }
    await writeFile(args.at(-1) as string, 'mixed');
    return {};
  }
}

function probeStub(durationMs: number): MediaProbe {
  return { probe: async () => audioProbe(durationMs) };
}

test('builds a deterministic main-track graph without music', () => {
  const graph = buildAudioMixGraph(
    makeSpec({ source: idleSource, music: null }),
    1000,
    3000,
  );
  assert.equal(graph.outputLabel, '[aout]');
  assert.equal(graph.durationMs, 2000);
  assert.match(graph.filterComplex, /\[0:a:0\]atrim=start=1:end=3/);
  assert.match(graph.filterComplex, /asetpts=PTS-STARTPTS/);
  assert.match(graph.filterComplex, /anull/);
  assert.doesNotMatch(graph.filterComplex, /amix/);
});

test('maps source operations to explicit filters', () => {
  const graph = buildAudioMixGraph(
    makeSpec({
      source: {
        gainDb: -3,
        normalize: true,
        levelChanges: [{ startMs: 0, endMs: 500, gainDb: -6 }],
        muteIntervals: [{ startMs: 1000, endMs: 1500 }],
        fades: [{ startMs: 0, endMs: 200, direction: 'in' }],
      },
      music: null,
    }),
    0,
    2000,
  );
  assert.match(graph.filterComplex, /dynaudnorm/);
  assert.match(graph.filterComplex, /volume=-3dB/);
  assert.match(
    graph.filterComplex,
    /volume=volume=-6dB:enable='between\(t,0,0\.5\)'/,
  );
  assert.match(
    graph.filterComplex,
    /volume=volume=0:enable='between\(t,1,1\.5\)'/,
  );
  assert.match(graph.filterComplex, /afade=t=in:st=0:d=0\.2/);
});

test('maps music offset, loop flags, gain and ducking', () => {
  const graph = buildAudioMixGraph(
    makeSpec({
      source: idleSource,
      music: {
        artifactId: 'music-1',
        sha256: 'a'.repeat(64),
        offsetMs: 500,
        loop: true,
        gainDb: -6,
        ducking: {
          thresholdDb: -20,
          ratio: 4,
          attackMs: 5,
          releaseMs: 250,
          reductionDb: 18,
        },
      },
    }),
    0,
    2000,
  );
  assert.match(
    graph.filterComplex,
    /\[1:a:0\]volume=-6dB,adelay=delays=500:all=1/,
  );
  assert.match(graph.filterComplex, /atrim=0:2/);
  assert.match(graph.filterComplex, /sidechaincompress=threshold=0\.1/);
  assert.match(graph.filterComplex, /ratio=10/);
  assert.match(
    graph.filterComplex,
    /amix=inputs=2:duration=first:normalize=0:dropout_transition=0/,
  );
});

async function withTempDirectory<T>(
  run: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-audio-mix-test-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('produces a passing report for a clean mix and never rewrites the source', async () => {
  await withTempDirectory(async (directory) => {
    const inputPath = join(directory, 'source.wav');
    const outputPath = join(directory, 'out', 'mix.wav');
    await writeFile(inputPath, 'source-bytes');
    const before = createHash('sha256')
      .update(await readFile(inputPath))
      .digest('hex');
    const runner = new FakeRunner();
    const report = await new AudioMixExecutor(runner, probeStub(2000)).execute({
      source: { inputPath, startMs: 0, endMs: 2000 },
      outputPath,
      spec: { source: idleSource, music: null },
    });
    assert.equal(report.passed, true);
    assert.deepEqual(report.findings, []);
    assert.equal(report.observedDurationMs, 2000);
    assert.equal(report.silent, false);
    assert.equal(await readFile(outputPath, 'utf8'), 'mixed');
    const after = createHash('sha256')
      .update(await readFile(inputPath))
      .digest('hex');
    assert.equal(after, before);
  });
});

test('rejects a raw filter graph instead of accepting arbitrary filters', async () => {
  await withTempDirectory(async (directory) => {
    const inputPath = join(directory, 'source.wav');
    await writeFile(inputPath, 'source-bytes');
    const runner = new FakeRunner();
    await assert.rejects(
      () =>
        new AudioMixExecutor(runner, probeStub(2000)).execute({
          source: { inputPath, startMs: 0, endMs: 2000 },
          outputPath: join(directory, 'mix.wav'),
          spec: {
            source: idleSource,
            music: null,
            filterComplex: 'volume=20dB',
          },
        }),
      (error: unknown) =>
        error instanceof AudioMixError &&
        error.code === 'AUDIO_MIX_INVALID_REQUEST',
    );
    assert.equal(runner.calls.length, 0);
  });
});

test('flags peak overload and full-track silence', async () => {
  await withTempDirectory(async (directory) => {
    const inputPath = join(directory, 'source.wav');
    await writeFile(inputPath, 'source-bytes');
    const runner = new FakeRunner();
    runner.peakDb = '0.0';
    runner.meanDb = '-91.0';
    const report = await new AudioMixExecutor(runner, probeStub(2000)).execute({
      source: { inputPath, startMs: 0, endMs: 2000 },
      outputPath: join(directory, 'mix.wav'),
      spec: { source: idleSource, music: null },
    });
    const codes = report.findings.map((finding) => finding.code);
    assert.ok(codes.includes('PEAK_OVERLOAD'));
    assert.ok(codes.includes('UNEXPECTED_SILENCE'));
    assert.equal(report.passed, false);
    assert.equal(report.silent, true);
    assert.equal(report.peakDb, 0);
  });
});

test('flags a duration mismatch beyond the tolerance', async () => {
  await withTempDirectory(async (directory) => {
    const inputPath = join(directory, 'source.wav');
    await writeFile(inputPath, 'source-bytes');
    const report = await new AudioMixExecutor(
      new FakeRunner(),
      probeStub(2300),
    ).execute({
      source: { inputPath, startMs: 0, endMs: 2000 },
      outputPath: join(directory, 'mix.wav'),
      spec: { source: idleSource, music: null },
    });
    assert.equal(report.passed, false);
    assert.ok(
      report.findings.some((finding) => finding.code === 'DURATION_MISMATCH'),
    );
  });
});

test('rejects a music digest that does not match the spec', async () => {
  await withTempDirectory(async (directory) => {
    const inputPath = join(directory, 'source.wav');
    const musicPath = join(directory, 'music.wav');
    await writeFile(inputPath, 'source-bytes');
    await writeFile(musicPath, 'music-bytes');
    const runner = new FakeRunner();
    await assert.rejects(
      () =>
        new AudioMixExecutor(runner, probeStub(2000)).execute({
          source: { inputPath, startMs: 0, endMs: 2000 },
          outputPath: join(directory, 'mix.wav'),
          musicPath,
          spec: {
            source: idleSource,
            music: {
              artifactId: 'music-1',
              sha256: 'b'.repeat(64),
              offsetMs: 0,
              loop: false,
              gainDb: 0,
              ducking: null,
            },
          },
        }),
      (error: unknown) =>
        error instanceof AudioMixError &&
        error.code === 'MUSIC_MATERIAL_MISMATCH',
    );
    assert.equal(runner.calls.length, 0);
  });
});

test('requires a music input when the spec references music', async () => {
  await withTempDirectory(async (directory) => {
    const inputPath = join(directory, 'source.wav');
    await writeFile(inputPath, 'source-bytes');
    await assert.rejects(
      () =>
        new AudioMixExecutor(new FakeRunner(), probeStub(2000)).execute({
          source: { inputPath, startMs: 0, endMs: 2000 },
          outputPath: join(directory, 'mix.wav'),
          spec: {
            source: idleSource,
            music: {
              artifactId: 'music-1',
              sha256: 'b'.repeat(64),
              offsetMs: 0,
              loop: false,
              gainDb: 0,
              ducking: null,
            },
          },
        }),
      (error: unknown) =>
        error instanceof AudioMixError && error.code === 'MUSIC_INPUT_MISSING',
    );
  });
});
