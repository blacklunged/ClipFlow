import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PreviewError } from '../../modules/sources/previews/preview-error.js';
import type { PreviewSource } from '../../modules/sources/previews/preview-media.js';
import type {
  PreviewProcessResult,
  PreviewProcessRunner,
} from './ffmpeg-source-preview.js';
import { FfmpegSourceWindow } from './ffmpeg-source-window.js';

function source(filePath: string, hasAudio = true): PreviewSource {
  return {
    id: 'artifact-video',
    sha256: 'a'.repeat(64),
    storageKey: filePath,
    mediaType: 'video/mp4',
    durationMs: 60_000,
    startTimeMs: 0,
    width: 1920,
    height: 1080,
    hasAudio,
  };
}

function probeJson(hasAudio: boolean): string {
  const streams: Array<Record<string, unknown>> = [
    {
      index: 0,
      codec_type: 'video',
      codec_name: 'h264',
      width: 640,
      height: 360,
      duration: '2.000000',
      bit_rate: '400000',
      r_frame_rate: '25/1',
      avg_frame_rate: '25/1',
      disposition: { attached_pic: 0 },
    },
  ];
  if (hasAudio)
    streams.push({
      index: 1,
      codec_type: 'audio',
      codec_name: 'aac',
      duration: '2.000000',
      bit_rate: '96000',
      channels: 2,
      sample_rate: '48000',
      disposition: { attached_pic: 0 },
    });
  return JSON.stringify({
    format: {
      format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
      duration: '2.000000',
      size: '123456',
      bit_rate: hasAudio ? '496000' : '400000',
    },
    streams,
  });
}

test('builds a downscaled H.264/AAC faststart window without cropping', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-source-window-'));
  const input = join(directory, 'source.mp4');
  await writeFile(input, 'fixture');
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const runner: PreviewProcessRunner = async (command, args) => {
    calls.push({ command, args });
    if (command === 'ffmpeg') {
      const output = args.at(-1);
      if (!output) throw new Error('output path missing');
      await writeFile(output, Buffer.alloc(2048, 7));
      return {
        code: 0,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: '',
        stdoutBytes: 0,
      } satisfies PreviewProcessResult;
    }
    return {
      code: 0,
      signal: null,
      stdout: Buffer.from(probeJson(true)),
      stderr: '',
      stdoutBytes: probeJson(true).length,
    };
  };
  const adapter = new FfmpegSourceWindow({ processRunner: runner });
  try {
    const generated = await adapter.generate({
      source: source(input),
      startMs: 1000,
      endMs: 3000,
      profile: 'source-window-360p',
    });
    assert.equal(generated.width, 640);
    assert.equal(generated.height, 360);
    assert.equal(generated.hasAudio, true);
    assert.equal(generated.videoBitrateKbps, 400);
    assert.equal(generated.audioBitrateKbps, 96);
    const args = calls[0]?.args ?? [];
    const filterIndex = args.indexOf('-vf');
    const filter = filterIndex >= 0 ? (args[filterIndex + 1] ?? '') : '';
    assert.match(filter, /trim=start=1\.000000:end=3\.000000/);
    assert.match(filter, /min\(640,iw\)/);
    assert.match(filter, /min\(360,ih\)/);
    assert.doesNotMatch(filter, /crop|pad/);
    assert.ok(args.includes('libx264'));
    assert.ok(args.includes('aac'));
    assert.ok(args.includes('+faststart'));
    assert.ok(args.includes('-pix_fmt'));
    assert.deepEqual(
      args.slice(args.indexOf('-map'), args.indexOf('-map') + 4),
      ['-map', '0:v:0', '-map', '0:a:0'],
    );
    await stat(generated.filePath);
    await generated.cleanup();
    await assert.rejects(() => stat(generated.filePath), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('handles an input without audio and omits AAC streams', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-source-window-'));
  const input = join(directory, 'silent.mp4');
  await writeFile(input, 'fixture');
  const calls: Array<readonly string[]> = [];
  const adapter = new FfmpegSourceWindow({
    processRunner: async (command, args) => {
      calls.push(args);
      if (command === 'ffmpeg') {
        const output = args.at(-1);
        if (!output) throw new Error('output path missing');
        await writeFile(output, Buffer.alloc(1024, 3));
        return {
          code: 0,
          signal: null,
          stdout: Buffer.alloc(0),
          stderr: '',
          stdoutBytes: 0,
        };
      }
      return {
        code: 0,
        signal: null,
        stdout: Buffer.from(probeJson(false)),
        stderr: '',
        stdoutBytes: probeJson(false).length,
      };
    },
  });
  try {
    const generated = await adapter.generate({
      source: source(input, false),
      startMs: 1000,
      endMs: 3000,
      profile: 'source-window-360p',
    });
    assert.equal(generated.hasAudio, false);
    assert.equal(generated.audioBitrateKbps, null);
    assert.ok(!calls[0]?.includes('0:a:0'));
    assert.ok(!calls[0]?.includes('aac'));
    await generated.cleanup();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('does not pass a remote URL to FFmpeg', async () => {
  let calls = 0;
  const adapter = new FfmpegSourceWindow({
    processRunner: async () => {
      calls += 1;
      throw new Error('must not run');
    },
  });
  await assert.rejects(
    () =>
      adapter.generate({
        source: source('https://example.com/source.mp4'),
        startMs: 1000,
        endMs: 3000,
        profile: 'source-window-360p',
      }),
    (error: unknown) =>
      error instanceof PreviewError && error.code === 'SOURCE_NOT_FOUND',
  );
  assert.equal(calls, 0);
});
