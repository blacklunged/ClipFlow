import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { FfmpegDecoder } from '../infrastructure/media/ffmpeg-decoder.js';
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
      const bytes = await readFile(valid);
      await writeFile(
        damaged,
        bytes.subarray(0, Math.max(1, bytes.length - 512)),
      );
      const checker = new Mp4QualityChecker(
        new FfprobeMediaProbe(),
        new FfmpegDecoder(),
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
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
