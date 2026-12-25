import { lstat, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export type TemporaryAttemptKind = 'render' | 'render-output' | 'job';

export interface OrphanCleanupOptions {
  rootDirectory: string;
  kind: TemporaryAttemptKind;
  minAgeMs?: number;
  nowMs?: number;
  protectedPaths?: Iterable<string>;
}

export const DEFAULT_ORPHAN_MAX_AGE_MS = 30 * 60_000;

const ATTEMPT_PATTERNS: Record<TemporaryAttemptKind, RegExp> = {
  render: /^render-[A-Za-z0-9]{6}$/,
  'render-output': /^\.clipflow-render-[A-Za-z0-9]{6}$/,
  job: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
};

const activeAttempts = new Map<string, number>();

function pathKey(path: string): string {
  return resolve(path);
}

export function defaultOrphanMaxAgeMs(): number {
  const raw = process.env.CLIPFLOW_ORPHAN_MAX_AGE_MS;
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_ORPHAN_MAX_AGE_MS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_ORPHAN_MAX_AGE_MS;
}

/** Marks an attempt path as live until the returned release function is called. */
export function markTemporaryPathActive(path: string): () => void {
  const key = pathKey(path);
  activeAttempts.set(key, (activeAttempts.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = activeAttempts.get(key) ?? 0;
    if (count <= 1) activeAttempts.delete(key);
    else activeAttempts.set(key, count - 1);
  };
}

/**
 * Deletes only old ClipFlow-created attempt directories with exact names. Symlinks,
 * unrelated names, fresh attempts and paths marked active are preserved.
 */
export async function cleanupOrphanedTemporaryDirectories(
  options: OrphanCleanupOptions,
): Promise<string[]> {
  const minAgeMs = options.minAgeMs ?? defaultOrphanMaxAgeMs();
  if (!Number.isSafeInteger(minAgeMs) || minAgeMs < 0)
    throw new RangeError('minAgeMs must be a nonnegative safe integer');
  const rootDirectory = resolve(options.rootDirectory);
  const pattern = ATTEMPT_PATTERNS[options.kind];
  const nowMs = options.nowMs ?? Date.now();
  const protectedPaths = new Set<string>(activeAttempts.keys());
  for (const path of options.protectedPaths ?? [])
    protectedPaths.add(pathKey(path));

  let names: string[];
  try {
    names = await readdir(rootDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const removed: string[] = [];
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const candidate = join(rootDirectory, name);
    if (protectedPaths.has(pathKey(candidate))) continue;
    try {
      const info = await lstat(candidate);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      if (nowMs - info.mtimeMs < minAgeMs) continue;
      await rm(candidate, { recursive: true, force: true });
      removed.push(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  return removed;
}
