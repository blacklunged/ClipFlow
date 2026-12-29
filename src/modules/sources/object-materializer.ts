import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import type {
  ObjectRef,
  ObjectStorage,
} from '../../contracts/object-storage.js';
import type { AcceptedObject } from './accepted-object.js';

export interface ObjectMaterializer {
  materialize(artifact: AcceptedObject, signal?: AbortSignal): Promise<string>;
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

  constructor(
    private readonly storage: ObjectStorage,
    private readonly directory: string,
  ) {}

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
    const pending = this.storage
      .materialize(ref, {
        directory: this.directory,
        filename,
        ...(signal ? { signal } : {}),
      })
      .then((result) => result.path)
      .catch((error) => {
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
    if (path) await unlink(path).catch(() => undefined);
  }

  async clear(): Promise<void> {
    const pending = [...this.paths.values()];
    this.paths.clear();
    for (const pathPromise of pending) {
      const path = await pathPromise.catch(() => undefined);
      if (path) await unlink(path).catch(() => undefined);
    }
  }
}
