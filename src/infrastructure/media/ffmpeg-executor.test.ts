import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MediaResourceManager } from '../process/media-resources.js';
import { FfmpegExecutionError, FfmpegExecutor } from './ffmpeg-executor.js';

describe('FfmpegExecutor', () => {
  it('parses progress emitted while the process runs', async () => {
    const updates: string[] = [];
    await new FfmpegExecutor(process.execPath).run(
      [
        '-e',
        "process.stdout.write('frame=1\\nout_time_ms=250000\\nprogress=continue\\n'); setTimeout(()=>process.stdout.write('progress=end\\n'), 20)",
      ],
      { onProgress: (p) => updates.push(p.progress ?? '') },
    );
    assert.deepEqual(updates, ['continue', 'end']);
  });

  it('maps timeout and abort and enforces output limits', async () => {
    await assert.rejects(
      () =>
        new FfmpegExecutor(process.execPath).run(
          ['-e', 'setTimeout(()=>{}, 5000)'],
          { timeoutMs: 30 },
        ),
      (e: unknown) => e instanceof FfmpegExecutionError && e.code === 'TIMEOUT',
    );
    const controller = new AbortController();
    const promise = new FfmpegExecutor(process.execPath).run(
      ['-e', 'setTimeout(()=>{}, 5000)'],
      { signal: controller.signal },
    );
    controller.abort();
    await assert.rejects(
      promise,
      (e: unknown) => e instanceof FfmpegExecutionError && e.code === 'ABORTED',
    );
    await assert.rejects(
      () =>
        new FfmpegExecutor(process.execPath).run([
          '-e',
          "process.stdout.write('x'.repeat(300000))",
        ]),
      (e: unknown) =>
        e instanceof FfmpegExecutionError && e.code === 'OUTPUT_LIMIT',
    );
  });

  it('rejects launch before spawning when the media disk budget is exhausted', async () => {
    const resources = new MediaResourceManager({
      minFreeBytes: 100,
      freeBytes: async () => 0,
    });
    await assert.rejects(
      () => new FfmpegExecutor(process.execPath, resources).run(['-e', '']),
      (error: unknown) =>
        error instanceof FfmpegExecutionError &&
        error.code === 'DISK_SPACE_INSUFFICIENT',
    );
  });
});
