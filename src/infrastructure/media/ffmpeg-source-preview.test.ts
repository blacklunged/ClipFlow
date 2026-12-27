import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PreviewError } from '../../modules/sources/previews/preview-error.js';
import type { PreviewSource } from '../../modules/sources/previews/preview-media.js';
import { MediaResourceManager } from '../process/media-resources.js';
import {
  FfmpegSourcePreview,
  PreviewProcessError,
  type PreviewProcessResult,
  runPreviewProcess,
} from './ffmpeg-source-preview.js';

function source(filePath: string): PreviewSource {
  return {
    id: 'artifact-video',
    sha256: 'a'.repeat(64),
    storageKey: filePath,
    mediaType: 'video/mp4',
    durationMs: 1300,
    startTimeMs: 0,
    width: 640,
    height: 360,
    hasAudio: true,
  };
}

test('streams ffprobe frame output to disk and builds the VFR index', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-source-preview-'));
  const input = join(directory, 'vfr.mp4');
  await writeFile(input, 'fixture');
  const resources = new MediaResourceManager({
    freeBytes: async () => 1024 * 1024 * 1024,
  });
  const calls: Array<{
    command: string;
    args: readonly string[];
    capture: boolean | undefined;
    output: string | undefined;
  }> = [];
  const adapter = new FfmpegSourcePreview({
    resources,
    processRunner: async (
      command,
      args,
      options,
    ): Promise<PreviewProcessResult> => {
      calls.push({
        command,
        args,
        capture: options?.captureStdout,
        output: options?.stdoutFile,
      });
      if (!options?.stdoutFile) throw new Error('stdout file missing');
      await writeFile(
        options.stdoutFile,
        '0.000000\nH.26[45] User Data Unregistered SEI message\n0.900000\n1.300000\n',
      );
      return {
        code: 0,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: '',
        stdoutBytes: 0,
      };
    },
  });
  try {
    const index = await adapter.readFrameIndex(source(input));
    assert.deepEqual(index.timestampsMs, [0, 900, 1300]);
    assert.equal(calls[0]?.command, 'ffprobe');
    assert.equal(calls[0]?.capture, false);
    assert.ok(calls[0]?.output);
    assert.ok(calls[0]?.args.includes('-show_frames'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('extracts the selected JPEG timestamp with bounded FFmpeg and cleans output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-source-frame-'));
  const input = join(directory, 'vfr.mp4');
  await writeFile(input, 'fixture');
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const adapter = new FfmpegSourcePreview({
    processRunner: async (command, args): Promise<PreviewProcessResult> => {
      calls.push({ command, args });
      if (command === 'ffmpeg') {
        const output = args.at(-1);
        if (!output) throw new Error('output path missing');
        await writeFile(output, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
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
        stdout: Buffer.from('{"streams":[{"width":320,"height":180}]}'),
        stderr: '',
        stdoutBytes: 43,
      };
    },
  });
  try {
    const generated = await adapter.extractFrame({
      source: source(input),
      frame: {
        frameIndex: 2,
        timestampMs: 1300,
        rawTimestampUs: 1_300_000,
      },
      maxWidth: 320,
      maxHeight: 180,
    });
    assert.equal(generated.width, 320);
    assert.equal(generated.height, 180);
    assert.equal(generated.mediaType, 'image/jpeg');
    const filterIndex = calls[0]?.args.indexOf('-vf') ?? -1;
    assert.ok(filterIndex >= 0);
    const filter = calls[0]?.args[filterIndex + 1] ?? '';
    assert.match(filter, /between\(t,1\.299500,1\.300500\)/);
    assert.ok(calls[0]?.args.includes('-copyts'));
    await stat(generated.filePath);
    await generated.cleanup();
    await assert.rejects(() => stat(generated.filePath), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects URL-like sources before invoking a process', async () => {
  let calls = 0;
  const adapter = new FfmpegSourcePreview({
    processRunner: async () => {
      calls += 1;
      throw new Error('must not run');
    },
  });
  await assert.rejects(
    () => adapter.readFrameIndex(source('https://example.com/source.mp4')),
    (error: unknown) =>
      error instanceof PreviewError && error.code === 'SOURCE_NOT_FOUND',
  );
  assert.equal(calls, 0);
});

test('runPreviewProcess streams stdout to a file without buffering it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-preview-process-'));
  const outputFile = join(directory, 'stdout.txt');
  try {
    const result = await runPreviewProcess(
      process.execPath,
      ['-e', "process.stdout.write('0\\n900\\n1300\\n')"],
      {
        stdoutFile: outputFile,
        captureStdout: false,
        maxStdoutBytes: 1024,
      },
    );
    assert.equal(result.code, 0);
    assert.equal(result.stdout.byteLength, 0);
    assert.ok(result.stdoutBytes > 0);
    assert.equal(await readFile(outputFile, 'utf8'), '0\n900\n1300\n');

    await assert.rejects(
      () =>
        runPreviewProcess(
          process.execPath,
          ['-e', "process.stdout.write('123456789')"],
          { maxStdoutBytes: 3 },
        ),
      (error: unknown) =>
        error instanceof PreviewProcessError && error.code === 'OUTPUT_LIMIT',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
