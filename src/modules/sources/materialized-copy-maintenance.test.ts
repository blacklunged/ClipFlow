import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { cleanupStaleMaterializedCopies } from './materialized-copy-maintenance.js';

describe('materialized copy cleanup', () => {
  it('removes stale dead-process directories and preserves active or unsafe entries', async () => {
    const root = await mkdtemp(
      join(tmpdir(), 'clipflow-materialized-cleanup-'),
    );
    try {
      const current = join(root, 'process-10');
      const dead = join(root, 'process-11');
      const foreign = join(root, 'not-owned');
      const linkedTarget = join(root, 'target');
      await mkdir(current);
      await mkdir(dead);
      await mkdir(foreign);
      await mkdir(linkedTarget);
      await writeFile(join(current, 'active.bin'), 'active');
      await writeFile(join(dead, 'stale.bin'), 'stale');
      await writeFile(join(linkedTarget, 'keep.bin'), 'keep');
      await symlink(linkedTarget, join(root, 'process-12'));

      const report = await cleanupStaleMaterializedCopies(root, {
        currentDirectory: current,
        staleAfterMs: 1000,
        now: () => Date.now() + 10_000,
        isProcessAlive: (pid) => pid === 10,
      });
      assert.equal(report.removedDirectories, 1);
      assert.equal(report.skippedActive, 1);
      assert.ok(report.skippedUnsafe >= 2);
      assert.equal(report.failures.length, 0);
      await assert.rejects(() => stat(dead));
      assert.equal((await stat(current)).isDirectory(), true);
      assert.equal((await stat(join(linkedTarget, 'keep.bin'))).isFile(), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('treats a missing root as an empty cleanup result', async () => {
    const result = await cleanupStaleMaterializedCopies(
      '/tmp/clipflow-no-such-materialized-root',
    );
    assert.deepEqual(result, {
      removedDirectories: 0,
      skippedActive: 0,
      skippedUnsafe: 0,
      failures: [],
    });
  });
});
