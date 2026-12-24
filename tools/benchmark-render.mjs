import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FfmpegClipRenderer } from '../dist/infrastructure/media/ffmpeg-clip-renderer.js';
import { FfmpegDecoder } from '../dist/infrastructure/media/ffmpeg-decoder.js';
import { FfmpegExecutor } from '../dist/infrastructure/media/ffmpeg-executor.js';
import { FfmpegSilenceDetector } from '../dist/infrastructure/media/ffmpeg-silence-detector.js';
import { FfprobeMediaProbe } from '../dist/infrastructure/media/ffprobe-media-probe.js';
import { Mp4QualityChecker } from '../dist/modules/clips/quality/mp4-quality.js';

function allocatedBytes(path) {
  const entry = statSync(path, { throwIfNoEntry: false });
  if (!entry) return 0;
  const bytes = entry.blocks * 512;
  if (!entry.isDirectory()) return bytes;
  try {
    return readdirSync(path).reduce(
      (total, name) => total + allocatedBytes(join(path, name)),
      bytes,
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return bytes;
  }
}

assert.equal(process.platform, 'linux');
assert.equal(
  process.argv.length,
  3,
  'Usage: node tools/benchmark-render.mjs <source.mp4>',
);
const inputPath = resolve(process.argv[2]);
const sourceStat = statSync(inputPath);
assert.ok(sourceStat.isFile());
const probe = new FfprobeMediaProbe();
const source = await probe.probe(inputPath);
assert.equal(source.durationMs, 60_000);
assert.ok(source.streams.some(({ kind }) => kind === 'audio'));

const directory = await mkdtemp(join(tmpdir(), 'clipflow-benchmark-'));
const outputPath = join(directory, 'final.mp4');
const executor = new FfmpegExecutor();
let ffmpeg;
const renderer = new FfmpegClipRenderer(
  {
    async run(args, options) {
      const result = await executor.run(['-benchmark', ...args], options);
      const cpu = /utime=([\d.]+)s stime=([\d.]+)s rtime=([\d.]+)s/.exec(
        result.stderr,
      );
      const rss = /maxrss=(\d+)kB/.exec(result.stderr);
      assert.ok(cpu && rss, 'FFmpeg did not report benchmark statistics');
      ffmpeg = {
        userSeconds: Number(cpu[1]),
        systemSeconds: Number(cpu[2]),
        wallSeconds: Number(cpu[3]),
        peakRssKiB: Number(rss[1]),
      };
    },
  },
  probe,
);

try {
  const profile = 'vertical-1080-v1';
  let peakWorkspaceBytes = allocatedBytes(directory);
  const sampleDisk = () => {
    peakWorkspaceBytes = Math.max(
      peakWorkspaceBytes,
      allocatedBytes(directory),
    );
  };
  const sampler = setInterval(sampleDisk, 100);
  const cpuStart = process.cpuUsage();
  const startedAt = performance.now();
  try {
    await renderer.render({
      inputPath,
      outputPath,
      startMs: 10_000,
      endMs: 40_000,
      profile,
    });
  } finally {
    clearInterval(sampler);
  }
  const wallSeconds = (performance.now() - startedAt) / 1000;
  const nodeCpu = process.cpuUsage(cpuStart);
  const nodePeakRssKiB = process.resourceUsage().maxRSS;
  sampleDisk();

  const output = await probe.probe(outputPath);
  const quality = await new Mp4QualityChecker(
    probe,
    new FfmpegDecoder(),
    new FfmpegSilenceDetector(),
  ).inspect(outputPath, { durationMs: 30_000, allowedVideoCodecs: ['h264'] });
  assert.ok(quality.passed, JSON.stringify(quality));
  const video = output.streams.find(({ kind }) => kind === 'video');
  assert.deepEqual([video?.width, video?.height], [1080, 1920]);
  console.log(
    JSON.stringify(
      {
        profile,
        source: { ...source, bytes: sourceStat.size },
        wallSeconds,
        ffmpeg,
        node: {
          userSeconds: nodeCpu.user / 1_000_000,
          systemSeconds: nodeCpu.system / 1_000_000,
          peakRssKiB: nodePeakRssKiB,
        },
        peakWorkspaceBytes,
        peakBytesIncludingSource: peakWorkspaceBytes + sourceStat.blocks * 512,
        output: { ...output, bytes: statSync(outputPath).size },
        quality,
      },
      null,
      2,
    ),
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
