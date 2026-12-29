import { lstat, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface MaterializedCopyCleanupOptions {
  readonly currentDirectory?: string;
  readonly staleAfterMs?: number;
  readonly now?: () => number;
  readonly isProcessAlive?: (pid: number) => boolean;
}

export interface MaterializedCopyCleanupReport {
  readonly removedDirectories: number;
  readonly skippedActive: number;
  readonly skippedUnsafe: number;
  readonly failures: readonly {
    readonly path: string;
    readonly code: string;
  }[];
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function safeRoot(rootDirectory: string): string {
  const root = resolve(rootDirectory);
  if (root === resolve('/') || root.length < 2)
    throw new RangeError('materialized root is unsafe');
  return root;
}

/**
 * Removes only process-owned materialization directories created by ClipFlow.
 * Symlinks and unknown directory names are never traversed or deleted.
 */
export async function cleanupStaleMaterializedCopies(
  rootDirectory: string,
  options: MaterializedCopyCleanupOptions = {},
): Promise<MaterializedCopyCleanupReport> {
  const root = safeRoot(rootDirectory);
  const current = options.currentDirectory
    ? resolve(options.currentDirectory)
    : null;
  const staleAfterMs = options.staleAfterMs ?? 24 * 60 * 60_000;
  if (!Number.isSafeInteger(staleAfterMs) || staleAfterMs < 0)
    throw new RangeError('staleAfterMs must be a nonnegative safe integer');
  const now = options.now ?? Date.now;
  const alive = options.isProcessAlive ?? processAlive;
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return {
        removedDirectories: 0,
        skippedActive: 0,
        skippedUnsafe: 0,
        failures: [],
      };
    throw error;
  }
  let removedDirectories = 0;
  let skippedActive = 0;
  let skippedUnsafe = 0;
  const failures: { path: string; code: string }[] = [];
  for (const name of names) {
    const match = /^process-(\d+)$/.exec(name);
    if (!match) {
      skippedUnsafe += 1;
      continue;
    }
    const path = join(root, name);
    if (current && path === current) {
      skippedActive += 1;
      continue;
    }
    try {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        skippedUnsafe += 1;
        continue;
      }
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0 || alive(pid)) {
        skippedActive += 1;
        continue;
      }
      if (now() - info.mtimeMs < staleAfterMs) {
        skippedActive += 1;
        continue;
      }
      await rm(path, { recursive: true, force: true });
      removedDirectories += 1;
    } catch (error) {
      failures.push({
        path: name,
        code:
          (error as NodeJS.ErrnoException).code &&
          typeof (error as NodeJS.ErrnoException).code === 'string'
            ? ((error as NodeJS.ErrnoException).code as string)
            : 'ERROR',
      });
    }
  }
  return { removedDirectories, skippedActive, skippedUnsafe, failures };
}
