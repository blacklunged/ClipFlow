import { AsyncLocalStorage } from 'node:async_hooks';
import { statfs } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export type MediaResourceErrorCode = 'CANCELLED' | 'DISK_SPACE_INSUFFICIENT';

export class MediaResourceError extends Error {
  constructor(
    readonly code: MediaResourceErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}

export interface MediaResourceRequest {
  path: string;
  signal?: AbortSignal;
  minFreeBytes?: number;
}

export interface MediaResourceManagerOptions {
  minFreeBytes?: number;
  freeBytes?: (path: string) => Promise<number>;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export const DEFAULT_MIN_FREE_DISK_BYTES = 256 * 1024 * 1024;

function positiveEnvironmentInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

async function freeDiskBytes(path: string): Promise<number> {
  let candidate = resolve(path);
  for (;;) {
    try {
      const stats = await statfs(candidate);
      return Number(stats.bavail) * Number(stats.bsize);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

function assertSafeBytes(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${name} must be a nonnegative safe integer`);
}

/**
 * Serializes heavy media work in FIFO order. Disk space is checked after a slot
 * is acquired and immediately before the operation starts. Nested operations
 * inherit the active slot through AsyncLocalStorage and cannot deadlock.
 */
export class MediaResourceManager {
  private readonly minFreeBytes: number;
  private readonly measureFreeBytes: (path: string) => Promise<number>;
  private readonly activeSlot = new AsyncLocalStorage<true>();
  private busy = false;
  private readonly waiters: Waiter[] = [];

  constructor(options: MediaResourceManagerOptions = {}) {
    this.minFreeBytes =
      options.minFreeBytes ??
      positiveEnvironmentInteger(
        'CLIPFLOW_MIN_FREE_DISK_BYTES',
        DEFAULT_MIN_FREE_DISK_BYTES,
      );
    assertSafeBytes(this.minFreeBytes, 'minFreeBytes');
    this.measureFreeBytes = options.freeBytes ?? freeDiskBytes;
  }

  async run<T>(
    operation: () => Promise<T> | T,
    request: MediaResourceRequest,
  ): Promise<T> {
    const minimum = request.minFreeBytes ?? this.minFreeBytes;
    assertSafeBytes(minimum, 'minFreeBytes');
    if (request.signal?.aborted)
      throw new MediaResourceError('CANCELLED', 'media work was cancelled');
    if (this.activeSlot.getStore()) {
      await this.checkDiskSpace(request.path, minimum, request.signal);
      return operation();
    }
    await this.acquire(request.signal);
    try {
      return await this.activeSlot.run(true, async () => {
        await this.checkDiskSpace(request.path, minimum, request.signal);
        return operation();
      });
    } finally {
      this.release();
    }
  }

  private async checkDiskSpace(
    path: string,
    minimum: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted)
      throw new MediaResourceError('CANCELLED', 'media work was cancelled');
    const available = await this.measureFreeBytes(path);
    if (!Number.isFinite(available) || available < minimum)
      throw new MediaResourceError(
        'DISK_SPACE_INSUFFICIENT',
        `available=${Number.isFinite(available) ? available : 'unknown'} required=${minimum} path=${path}`,
      );
    if (signal?.aborted)
      throw new MediaResourceError('CANCELLED', 'media work was cancelled');
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(
            new MediaResourceError('CANCELLED', 'media work was cancelled'),
          );
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private release(): void {
    for (;;) {
      const waiter = this.waiters.shift();
      if (!waiter) {
        this.busy = false;
        return;
      }
      if (waiter.onAbort)
        waiter.signal?.removeEventListener('abort', waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.reject(
          new MediaResourceError('CANCELLED', 'media work was cancelled'),
        );
        continue;
      }
      waiter.resolve();
      return;
    }
  }
}

const GLOBAL_MANAGER = Symbol.for('clipflow.media-resource-manager');

export function getDefaultMediaResourceManager(): MediaResourceManager {
  const globalState = globalThis as typeof globalThis & {
    [GLOBAL_MANAGER]?: MediaResourceManager;
  };
  globalState[GLOBAL_MANAGER] ??= new MediaResourceManager();
  return globalState[GLOBAL_MANAGER];
}
