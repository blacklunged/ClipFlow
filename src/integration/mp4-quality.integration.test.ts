import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { FfmpegDecoder } from '../infrastructure/media/ffmpeg-decoder.js';
import { FfmpegSilenceDetector } from '../infrastructure/media/ffmpeg-silence-detector.js';
import { FfprobeMediaProbe } from '../infrastructure/media/ffprobe-media-probe.js';
import { Mp4QualityChecker } from '../modules/clips/quality/mp4-quality.js';

const exec = promisify(execFile);
describe('real MP4 quality check', () => {
  it('accepts a valid file and finds tail corruption', {
    timeout: 20_000,
  }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clipflow-quality-'));
    try {
      const valid = join(directory, 'valid.mp4');
      const damaged = join(directory, 'damaged.mp4');
      const silent = join(directory, 'silent.mp4');
      const tone = join(directory, 'tone.mp4');
      await exec('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=64x64:rate=10',
        '-t',
        '1',
        '-c:v',
        'libx264',
        '-movflags',
        '+faststart',
        valid,
      ]);
      for (const [audio, output] of [
        ['anullsrc=r=48000:cl=stereo', silent],
        ['sine=frequency=440:sample_rate=48000', tone],
      ] as const) {
        await exec('ffmpeg', [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc=size=64x64:rate=10',
          '-f',
          'lavfi',
          '-i',
          audio,
          '-t',
          '1',
          '-c:v',
          'libx264',
          '-c:a',
          'aac',
          '-shortest',
          '-movflags',
          '+faststart',
          output,
        ]);
      }
      const bytes = await readFile(valid);
      await writeFile(
        damaged,
        bytes.subarray(0, Math.max(1, bytes.length - 512)),
      );
      const checker = new Mp4QualityChecker(
        new FfprobeMediaProbe(),
        new FfmpegDecoder(),
        new FfmpegSilenceDetector(),
      );
      assert.equal((await checker.inspect(valid)).passed, true);
      const report = await checker.inspect(damaged);
      assert.equal(report.passed, false);
      assert.ok(
        report.findings.some(
          (finding) =>
            finding.code === 'PROBE_FAILED' ||
            finding.code === 'FULL_DECODE_FAILED',
        ),
      );
      const silentReport = await checker.inspect(silent);
      const silentFinding = silentReport.findings.find(
        (finding) => finding.code === 'AUDIO_SILENT',
      );
      assert.equal(silentReport.passed, true);
      assert.deepEqual(silentFinding?.severity, 'warning');
      const toneReport = await checker.inspect(tone);
      assert.equal(
        toneReport.findings.some((finding) => finding.code === 'AUDIO_SILENT'),
        false,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
