import { createHash } from 'node:crypto';
import { mkdir, statfs, unlink } from 'node:fs/promises';
import {
  ObjectStorageError,
  type ObjectRef,
  type ObjectStorage,
} from '../../contracts/object-storage.js';
import type { AcceptedObject } from './accepted-object.js';

export interface ObjectMaterializer {
  materialize(artifact: AcceptedObject, signal?: AbortSignal): Promise<string>;
}

export interface MaterializedCopyMetrics {
  readonly attempts: number;
  readonly failures: number;
  readonly bytes: number;
  readonly totalMaterializeMs: number;
  readonly activeCopies: number;
  readonly cleanupFailures: number;
}

export interface CachedObjectMaterializerOptions {
  readonly minFreeDiskBytes?: number;
  readonly availableBytes?: (directory: string) => Promise<number>;
  readonly now?: () => number;
}

function safeId(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) return value;
  return createHash('sha256').update(value).digest('hex');
}

export function objectRefFor(artifact: AcceptedObject): ObjectRef {
  if ((artifact.backend ?? 'local') !== 's3')
    throw new Error('OBJECT_NOT_REMOTE');
  return {
    id: artifact.id,
    backend: 's3',
    key: artifact.storageKey,
    versionId: artifact.versionId ?? null,
    etag: artifact.etag ?? null,
    sizeBytes: artifact.sizeBytes,
    sha256: artifact.sha256,
  };
}

/** Materializes remote accepted bytes into a process-owned, reusable local cache. */
export class CachedObjectMaterializer implements ObjectMaterializer {
  private readonly paths = new Map<string, Promise<string>>();
  private attempts = 0;
  private failures = 0;
  private bytes = 0;
  private totalMaterializeMs = 0;
  private cleanupFailures = 0;
  private readonly minFreeDiskBytes: number;
  private readonly availableBytes: (directory: string) => Promise<number>;
  private readonly now: () => number;

  constructor(
    private readonly storage: ObjectStorage,
    private readonly directory: string,
    options: CachedObjectMaterializerOptions = {},
  ) {
    this.minFreeDiskBytes = options.minFreeDiskBytes ?? 256 * 1024 * 1024;
    if (
      !Number.isSafeInteger(this.minFreeDiskBytes) ||
      this.minFreeDiskBytes < 0
    )
      throw new RangeError('minFreeDiskBytes must be a nonnegative integer');
    this.availableBytes =
      options.availableBytes ??
      (async (directory) => {
        const info = await statfs(directory);
        return info.bavail * info.bsize;
      });
    this.now = options.now ?? Date.now;
  }

  async materialize(
    artifact: AcceptedObject,
    signal?: AbortSignal,
  ): Promise<string> {
    if ((artifact.backend ?? 'local') === 'local') return artifact.storageKey;
    const ref = objectRefFor(artifact);
    const key = `${ref.id}:${ref.key}:${ref.versionId ?? ref.etag ?? ref.sha256}`;
    const existing = this.paths.get(key);
    if (existing) return existing;
    const filename = `${safeId(ref.id)}-${ref.sha256.slice(0, 16)}.bin`;
    const startedAt = this.now();
    this.attempts += 1;
    const pending = (async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      if ((await this.availableBytes(this.directory)) < this.minFreeDiskBytes)
        throw new ObjectStorageError(
          'UNAVAILABLE',
          'insufficient free space for materialized object',
        );
      const result = await this.storage.materialize(ref, {
        directory: this.directory,
        filename,
        ...(signal ? { signal } : {}),
      });
      return result.path;
    })()
      .then((path) => {
        this.bytes += ref.sizeBytes;
        this.totalMaterializeMs += this.now() - startedAt;
        return path;
      })
      .catch((error) => {
        this.failures += 1;
        this.paths.delete(key);
        throw error;
      });
    this.paths.set(key, pending);
    return pending;
  }

  async release(artifact: AcceptedObject): Promise<void> {
    if ((artifact.backend ?? 'local') === 'local') return;
    const ref = objectRefFor(artifact);
    const key = `${ref.id}:${ref.key}:${ref.versionId ?? ref.etag ?? ref.sha256}`;
    const pending = this.paths.get(key);
    if (!pending) return;
    this.paths.delete(key);
    const path = await pending.catch(() => undefined);
    if (path)
      await unlink(path).catch(() => {
        this.cleanupFailures += 1;
      });
  }

  async clear(): Promise<void> {
    const pending = [...this.paths.values()];
    this.paths.clear();
    for (const pathPromise of pending) {
      const path = await pathPromise.catch(() => undefined);
      if (path)
        await unlink(path).catch(() => {
          this.cleanupFailures += 1;
        });
    }
  }

  metrics(): MaterializedCopyMetrics {
    return {
      attempts: this.attempts,
      failures: this.failures,
      bytes: this.bytes,
      totalMaterializeMs: this.totalMaterializeMs,
      activeCopies: this.paths.size,
      cleanupFailures: this.cleanupFailures,
    };
  }
}
