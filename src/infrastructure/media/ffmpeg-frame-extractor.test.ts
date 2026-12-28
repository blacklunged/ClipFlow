import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  parseFrameTimeline,
  FfmpegExactFrameExtractor,
} from './ffmpeg-frame-extractor.js';

test('parses VFR frame timestamps despite ffprobe side-data lines', () => {
  assert.deepEqual(
    parseFrameTimeline(
      '0.000000\nH.26[45] User Data Unregistered SEI message\n0.900000\n1.300000\n',
    ),
    [
      { rawTimeSec: 0, timestampMs: 0 },
      { rawTimeSec: 0.9, timestampMs: 900 },
      { rawTimeSec: 1.3, timestampMs: 1300 },
    ],
  );
});

test('caches exact frames by source checksum and timestamp', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-frame-cache-'));
  const file = join(directory, 'vfr.mp4');
  await writeFile(file, 'fixture');
  let ffprobeRuns = 0;
  let ffmpegRuns = 0;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const extractor = new FfmpegExactFrameExtractor({}, async (command) => {
    if (command === 'ffprobe') {
      ffprobeRuns += 1;
      return {
        code: 0,
        signal: null,
        stdout: Buffer.from('0.000000\n0.900000\n1.300000\n'),
        stderr: '',
      };
    }
    ffmpegRuns += 1;
    return { code: 0, signal: null, stdout: jpeg, stderr: '' };
  });
  const source = {
    id: 'video-1',
    sha256: 'a'.repeat(64),
    storageKey: file,
    durationMs: 1_300,
    startTimeMs: 0,
    displayWidth: 1280,
    displayHeight: 720,
  };
  try {
    const first = await extractor.extract(source, 900, 'next');
    const second = await extractor.extract(source, 900, 'next');
    assert.equal(first.timestampMs, 1_300);
    assert.equal(first.cached, false);
    assert.equal(second.timestampMs, 1_300);
    assert.equal(second.cached, true);
    assert.equal(ffprobeRuns, 1);
    assert.equal(ffmpegRuns, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
