import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BoundedProcessError, runBoundedProcess } from './bounded-process.js';

describe('runBoundedProcess', () => {
  it('passes arguments without a shell and captures output', async () => {
    const result = await runBoundedProcess('/bin/echo', ['a; echo injected']);
    assert.equal(result.code, 0);
    assert.equal(result.stdout.toString(), 'a; echo injected\n');
    assert.equal(result.stderr, '');
  });

  it('times out and kills a long-running process', async () => {
    await assert.rejects(
      () =>
        runBoundedProcess('/bin/sleep', ['5'], {
          timeoutMs: 50,
          killGraceMs: 50,
        }),
      (error: unknown) =>
        error instanceof BoundedProcessError && error.code === 'TIMEOUT',
    );
  });

  it('honours cancellation and output limits', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(
      () =>
        runBoundedProcess('/bin/sleep', ['5'], {
          signal: controller.signal,
          killGraceMs: 50,
        }),
      (error: unknown) =>
        error instanceof BoundedProcessError && error.code === 'ABORTED',
    );
    await assert.rejects(
      () =>
        runBoundedProcess('/usr/bin/yes', [], {
          maxStdoutBytes: 32,
          killGraceMs: 50,
        }),
      (error: unknown) =>
        error instanceof BoundedProcessError && error.code === 'OUTPUT_LIMIT',
    );
  });

  it('reports a missing executable explicitly', async () => {
    await assert.rejects(
      () => runBoundedProcess('/definitely/missing/clipflow-bin', []),
      (error: unknown) =>
        error instanceof BoundedProcessError && error.code === 'SPAWN_FAILED',
    );
  });
});
