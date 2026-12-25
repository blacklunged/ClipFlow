import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BoundedProcessError, runBoundedProcess } from './bounded-process.js';
import { MediaResourceError, MediaResourceManager } from './media-resources.js';
import {
  cleanupOrphanedTemporaryDirectories,
  markTemporaryPathActive,
} from './temporary-artifacts.js';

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

  it('kills descendants with the process tree', async () => {
    let childPid = 0;
    await assert.rejects(
      () =>
        runBoundedProcess(
          process.execPath,
          [
            '-e',
            "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setTimeout(()=>{},5000)'],{stdio:'ignore'}); console.log(child.pid); setTimeout(()=>{},5000)",
          ],
          {
            timeoutMs: 50,
            killGraceMs: 50,
            onStdout: (chunk) => {
              childPid = Number(chunk.toString().trim());
            },
          },
        ),
      (error: unknown) =>
        error instanceof BoundedProcessError && error.code === 'TIMEOUT',
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.notEqual(childPid, 0);
    assert.throws(
      () => process.kill(childPid, 0),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH',
    );
  });
});

describe('MediaResourceManager', () => {
  it('serializes media work in FIFO order, supports cancellation and reentrancy', async () => {
    const manager = new MediaResourceManager({
      minFreeBytes: 0,
      freeBytes: async () => 1024 * 1024,
    });
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const first = manager.run(
      async () => {
        order.push('first:start');
        firstStarted();
        await firstGate;
        await manager.run(() => order.push('first:nested'), {
          path: '/tmp',
        });
        order.push('first:end');
      },
      { path: '/tmp' },
    );
    await started;
    const second = manager.run(() => order.push('second'), { path: '/tmp' });
    const third = manager.run(() => order.push('third'), { path: '/tmp' });
    const cancelled = new AbortController();
    let cancelledRan = false;
    const rejected = manager.run(
      () => {
        cancelledRan = true;
      },
      { path: '/tmp', signal: cancelled.signal },
    );
    cancelled.abort();
    await assert.rejects(
      rejected,
      (error: unknown) =>
        error instanceof MediaResourceError && error.code === 'CANCELLED',
    );
    assert.deepEqual(order, ['first:start']);
    releaseFirst();
    await Promise.all([first, second, third]);
    assert.equal(cancelledRan, false);
    assert.deepEqual(order, [
      'first:start',
      'first:nested',
      'first:end',
      'second',
      'third',
    ]);
  });

  it('rejects the operation before start when disk space is insufficient', async () => {
    const manager = new MediaResourceManager({
      minFreeBytes: 100,
      freeBytes: async () => 99,
    });
    let started = false;
    await assert.rejects(
      manager.run(
        () => {
          started = true;
        },
        { path: '/tmp' },
      ),
      (error: unknown) =>
        error instanceof MediaResourceError &&
        error.code === 'DISK_SPACE_INSUFFICIENT',
    );
    assert.equal(started, false);
  });
});

describe('cleanupOrphanedTemporaryDirectories', () => {
  it('removes only old inactive ClipFlow attempts and preserves unrelated entries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-cleanup-'));
    const outside = await mkdtemp(join(tmpdir(), 'clipflow-outside-'));
    try {
      const oldAttempt = join(root, 'render-ABC123');
      const activeAttempt = join(root, 'render-DEF456');
      const freshAttempt = join(root, 'render-GHI789');
      const unrelated = join(root, 'render-notes');
      const regularFile = join(root, 'render-JKL012');
      const symlinkAttempt = join(root, 'render-MNO345');
      for (const path of [oldAttempt, activeAttempt, freshAttempt, unrelated]) {
        await mkdir(path);
        await writeFile(join(path, 'file.tmp'), 'temporary');
      }
      await writeFile(regularFile, 'keep');
      await symlink(outside, symlinkAttempt, 'dir');
      await writeFile(join(outside, 'keep.txt'), 'keep');
      const nowMs = Date.now() + 120_000;
      await utimes(freshAttempt, nowMs / 1000, nowMs / 1000);
      const release = markTemporaryPathActive(activeAttempt);
      try {
        const removed = await cleanupOrphanedTemporaryDirectories({
          rootDirectory: root,
          kind: 'render',
          minAgeMs: 60_000,
          nowMs,
        });
        assert.deepEqual(removed, [oldAttempt]);
      } finally {
        release();
      }
      await stat(activeAttempt);
      await stat(freshAttempt);
      await stat(unrelated);
      await stat(regularFile);
      await stat(symlinkAttempt);
      await stat(join(outside, 'keep.txt'));
      await assert.rejects(() => stat(oldAttempt));
    } finally {
      await rm(outside, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });
});
