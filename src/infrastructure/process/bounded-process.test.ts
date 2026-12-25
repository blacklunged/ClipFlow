import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { BoundedProcessError, runBoundedProcess } from './bounded-process.js';
import { MediaResourceError, MediaResourceManager } from './media-resources.js';
import {
  cleanupOrphanedTemporaryDirectories,
  markTemporaryPathActive,
} from './temporary-artifacts.js';

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForLog(path: string, expected: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = await readFile(path, 'utf8').catch(() => '');
    if (value.split('\n').includes(expected)) return;
    if (Date.now() >= deadline)
      throw new Error(`timed out waiting for ${expected}: ${value}`);
    await delay(10);
  }
}

async function claimFiles(directory: string): Promise<string[]> {
  return (await readdir(directory).catch(() => [])).filter((name) =>
    /^claim-[0-9a-f-]+\.json$/.test(name),
  );
}

async function waitForClaimCount(
  directory: string,
  expected: number,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    if ((await claimFiles(directory)).length === expected) return;
    if (Date.now() >= deadline)
      throw new Error(
        `timed out waiting for ${expected} claims in ${directory}`,
      );
    await delay(10);
  }
}

async function writeHostWorker(root: string): Promise<string> {
  const moduleUrl = pathToFileURL(join(__dirname, 'media-resources.js')).href;
  const scriptPath = join(root, 'host-worker.mjs');
  await writeFile(
    scriptPath,
    [
      "import { access, appendFile } from 'node:fs/promises';",
      `import { MediaResourceManager } from ${JSON.stringify(moduleUrl)};`,
      'const [id, logPath, gatePath, lockDirectory] = process.argv.slice(2);',
      'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
      'const exists = (path) => access(path).then(() => true, () => false);',
      'const manager = new MediaResourceManager({',
      '  lockDirectory,',
      '  minFreeBytes: 0,',
      '  freeBytes: async () => 1024,',
      '  pollIntervalMs: 5,',
      '  heartbeatIntervalMs: 20,',
      '  staleAfterMs: 500,',
      '});',
      'await manager.run(async () => {',
      "  await appendFile(logPath, 'start:' + id + '\\n');",
      '  while (!(await exists(gatePath))) await sleep(5);',
      "  await appendFile(logPath, 'end:' + id + '\\n');",
      '}, { path: lockDirectory });',
      '',
    ].join('\n'),
  );
  return scriptPath;
}

function startHostWorker(
  scriptPath: string,
  args: readonly string[],
): {
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderr: () => string;
} {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, exited, stderr: () => stderr };
}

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
            timeoutMs: 500,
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

  it('serializes separate Node.js processes on one host-wide lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-host-lock-'));
    const scriptPath = await writeHostWorker(root);
    const lockDirectory = join(root, 'locks');
    const logPath = join(root, 'events.log');
    const gatePath = join(root, 'release');
    const first = startHostWorker(scriptPath, [
      'first',
      logPath,
      gatePath,
      lockDirectory,
    ]);
    let second: ReturnType<typeof startHostWorker> | undefined;
    try {
      await waitForLog(logPath, 'start:first');
      second = startHostWorker(scriptPath, [
        'second',
        logPath,
        gatePath,
        lockDirectory,
      ]);
      await waitForClaimCount(lockDirectory, 2);
      await delay(100);
      assert.equal(second.child.exitCode, null);
      assert.doesNotMatch(await readFile(logPath, 'utf8'), /start:second/);

      await writeFile(gatePath, 'release');
      const [firstExit, secondExit] = await Promise.all([
        first.exited,
        second.exited,
      ]);
      assert.equal(firstExit.code, 0, first.stderr());
      assert.equal(secondExit.code, 0, second.stderr());
      assert.deepEqual((await readFile(logPath, 'utf8')).trim().split('\n'), [
        'start:first',
        'end:first',
        'start:second',
        'end:second',
      ]);
      await waitForClaimCount(lockDirectory, 0);
    } finally {
      for (const worker of [first, second]) {
        if (worker?.child.exitCode === null) worker.child.kill('SIGKILL');
      }
      await Promise.allSettled([
        first.exited,
        ...(second ? [second.exited] : []),
      ]);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('recovers a host lock after its owner process is killed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-host-recovery-'));
    const scriptPath = await writeHostWorker(root);
    const lockDirectory = join(root, 'locks');
    const logPath = join(root, 'events.log');
    const gatePath = join(root, 'release');
    const owner = startHostWorker(scriptPath, [
      'owner',
      logPath,
      gatePath,
      lockDirectory,
    ]);
    let successor: ReturnType<typeof startHostWorker> | undefined;
    try {
      await waitForLog(logPath, 'start:owner');
      await waitForClaimCount(lockDirectory, 1);
      owner.child.kill('SIGKILL');
      const ownerExit = await owner.exited;
      assert.equal(ownerExit.signal, 'SIGKILL');
      assert.equal((await claimFiles(lockDirectory)).length, 1);

      successor = startHostWorker(scriptPath, [
        'successor',
        logPath,
        gatePath,
        lockDirectory,
      ]);
      await waitForLog(logPath, 'start:successor');
      await writeFile(gatePath, 'release');
      const successorExit = await successor.exited;
      assert.equal(successorExit.code, 0, successor.stderr());
      await waitForClaimCount(lockDirectory, 0);
    } finally {
      for (const worker of [owner, successor]) {
        if (worker?.child.exitCode === null) worker.child.kill('SIGKILL');
      }
      await Promise.allSettled([
        owner.exited,
        ...(successor ? [successor.exited] : []),
      ]);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('removes an old claim whose heartbeat is stale', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-host-stale-'));
    const lockDirectory = join(root, 'locks');
    const claimPath = join(
      lockDirectory,
      'claim-00000000-0000-4000-8000-000000000001.json',
    );
    try {
      await mkdir(lockDirectory, { recursive: true });
      await writeFile(
        claimPath,
        JSON.stringify({
          token: '00000000-0000-4000-8000-000000000001',
          pid: 999_999,
          host: 'another-host',
          createdAtMs: Date.now() - 10_000,
        }),
      );
      const oldSeconds = (Date.now() - 10_000) / 1000;
      await utimes(claimPath, oldSeconds, oldSeconds);
      let started = false;
      await new MediaResourceManager({
        lockDirectory,
        minFreeBytes: 0,
        freeBytes: async () => 1024,
        pollIntervalMs: 5,
        heartbeatIntervalMs: 20,
        staleAfterMs: 100,
      }).run(
        () => {
          started = true;
        },
        { path: root },
      );
      assert.equal(started, true);
      await assert.rejects(() => stat(claimPath));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('cancels a cross-process wait without starting the callback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-host-cancel-'));
    const scriptPath = await writeHostWorker(root);
    const lockDirectory = join(root, 'locks');
    const logPath = join(root, 'events.log');
    const gatePath = join(root, 'release');
    const owner = startHostWorker(scriptPath, [
      'owner',
      logPath,
      gatePath,
      lockDirectory,
    ]);
    try {
      await waitForLog(logPath, 'start:owner');
      await waitForClaimCount(lockDirectory, 1);
      const controller = new AbortController();
      let started = false;
      const manager = new MediaResourceManager({
        lockDirectory,
        minFreeBytes: 0,
        freeBytes: async () => 1024,
        pollIntervalMs: 5,
        heartbeatIntervalMs: 20,
        staleAfterMs: 500,
      });
      const waiting = manager.run(
        () => {
          started = true;
        },
        { path: root, signal: controller.signal },
      );
      await waitForClaimCount(lockDirectory, 2);
      controller.abort();
      await assert.rejects(
        waiting,
        (error: unknown) =>
          error instanceof MediaResourceError && error.code === 'CANCELLED',
      );
      assert.equal(started, false);
      await waitForClaimCount(lockDirectory, 1);

      await writeFile(gatePath, 'release');
      const ownerExit = await owner.exited;
      assert.equal(ownerExit.code, 0, owner.stderr());
    } finally {
      if (owner.child.exitCode === null) owner.child.kill('SIGKILL');
      await Promise.allSettled([owner.exited]);
      await rm(root, { recursive: true, force: true });
    }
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
