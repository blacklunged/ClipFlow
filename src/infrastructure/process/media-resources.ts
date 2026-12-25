import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  statfs,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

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
  lockDirectory?: string;
  heartbeatIntervalMs?: number;
  staleAfterMs?: number;
  pollIntervalMs?: number;
  isProcessAlive?: (pid: number) => boolean;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface HostClaim {
  token: string;
  pid: number;
  host: string;
  createdAtMs: number;
}

interface HostLease {
  release(): Promise<void>;
}

export const DEFAULT_MIN_FREE_DISK_BYTES = 256 * 1024 * 1024;
export const DEFAULT_LOCK_STALE_MS = 15_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 2_000;
export const DEFAULT_LOCK_POLL_INTERVAL_MS = 50;

const heldHostSlots = new AsyncLocalStorage<ReadonlySet<string>>();

function positiveEnvironmentInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`${name} must be a positive safe integer`);
}

function assertSafeBytes(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${name} must be a nonnegative safe integer`);
}

function processOwnerKey(): string {
  if (typeof process.getuid === 'function') return String(process.getuid());
  return (process.env.USER ?? 'user').replace(/[^A-Za-z0-9._-]/g, '_');
}

function defaultLockDirectory(): string {
  const configured = process.env.CLIPFLOW_MEDIA_LOCK_DIR?.trim();
  if (configured) return resolve(configured);
  return join(tmpdir(), `clipflow-media-locks-${processOwnerKey()}`);
}

function defaultProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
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

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function waitForPoll(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted)
    return Promise.reject(
      new MediaResourceError('CANCELLED', 'media work was cancelled'),
    );
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new MediaResourceError('CANCELLED', 'media work was cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Serializes heavy media work locally and across processes on the host. Each
 * contender atomically creates a unique claim file; the oldest live claim owns
 * the host slot. Heartbeats and process checks allow deterministic recovery of
 * claims left behind by a crashed owner. Disk space is checked only after the
 * host slot is held. Nested operations inherit the slot and cannot deadlock.
 */
export class MediaResourceManager {
  private readonly minFreeBytes: number;
  private readonly measureFreeBytes: (path: string) => Promise<number>;
  private readonly lockDirectory: string;
  private readonly heartbeatIntervalMs: number;
  private readonly staleAfterMs: number;
  private readonly pollIntervalMs: number;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly host = hostname();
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
    this.lockDirectory = resolve(
      options.lockDirectory ?? defaultLockDirectory(),
    );
    this.staleAfterMs =
      options.staleAfterMs ??
      positiveEnvironmentInteger(
        'CLIPFLOW_MEDIA_LOCK_STALE_MS',
        DEFAULT_LOCK_STALE_MS,
      );
    assertPositiveInteger(this.staleAfterMs, 'staleAfterMs');
    const configuredHeartbeat =
      options.heartbeatIntervalMs ??
      positiveEnvironmentInteger(
        'CLIPFLOW_MEDIA_LOCK_HEARTBEAT_MS',
        DEFAULT_HEARTBEAT_INTERVAL_MS,
      );
    this.heartbeatIntervalMs = Math.min(
      configuredHeartbeat,
      Math.max(1, Math.floor(this.staleAfterMs / 3)),
    );
    assertPositiveInteger(this.heartbeatIntervalMs, 'heartbeatIntervalMs');
    if (this.heartbeatIntervalMs >= this.staleAfterMs)
      throw new RangeError(
        'heartbeatIntervalMs must be less than staleAfterMs',
      );
    this.pollIntervalMs =
      options.pollIntervalMs ??
      positiveEnvironmentInteger(
        'CLIPFLOW_MEDIA_LOCK_POLL_MS',
        DEFAULT_LOCK_POLL_INTERVAL_MS,
      );
    assertPositiveInteger(this.pollIntervalMs, 'pollIntervalMs');
    this.isProcessAlive = options.isProcessAlive ?? defaultProcessAlive;
  }

  async run<T>(
    operation: () => Promise<T> | T,
    request: MediaResourceRequest,
  ): Promise<T> {
    const minimum = request.minFreeBytes ?? this.minFreeBytes;
    assertSafeBytes(minimum, 'minFreeBytes');
    if (request.signal?.aborted)
      throw new MediaResourceError('CANCELLED', 'media work was cancelled');
    if (
      this.activeSlot.getStore() ||
      heldHostSlots.getStore()?.has(this.lockDirectory)
    ) {
      await this.checkDiskSpace(request.path, minimum, request.signal);
      return operation();
    }
    await this.acquire(request.signal);
    try {
      return await this.activeSlot.run(true, async () => {
        const lease = await this.acquireHostLease(request.signal);
        try {
          return await this.withHostSlot(async () => {
            await this.checkDiskSpace(request.path, minimum, request.signal);
            return operation();
          });
        } finally {
          await lease.release();
        }
      });
    } finally {
      this.release();
    }
  }

  private withHostSlot<T>(operation: () => Promise<T>): Promise<T> {
    const next = new Set(heldHostSlots.getStore() ?? []);
    next.add(this.lockDirectory);
    return heldHostSlots.run(next, operation);
  }

  private async ensureLockDirectory(): Promise<void> {
    await mkdir(this.lockDirectory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.lockDirectory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error('media lock directory must be a real directory');
  }

  private async acquireHostLease(signal?: AbortSignal): Promise<HostLease> {
    await this.ensureLockDirectory();
    const token = randomUUID();
    const claimPath = join(this.lockDirectory, `claim-${token}.json`);
    const heartbeatPath = join(this.lockDirectory, `claim-${token}.hb`);
    const claim: HostClaim = {
      token,
      pid: process.pid,
      host: this.host,
      createdAtMs: Date.now(),
    };
    await writeFile(claimPath, JSON.stringify(claim), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    try {
      await writeFile(heartbeatPath, '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      await unlink(claimPath).catch(() => undefined);
      throw error;
    }

    let released = false;
    const heartbeat = async () => {
      if (released) return;
      const now = new Date();
      try {
        await utimes(heartbeatPath, now, now);
      } catch (error) {
        if (!isMissingFile(error)) throw error;
        if (released) return;
        await writeFile(heartbeatPath, '', { flag: 'wx', mode: 0o600 }).catch(
          (writeError: unknown) => {
            if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST')
              throw writeError;
          },
        );
      }
    };
    const timer = setInterval(() => {
      void heartbeat().catch(() => undefined);
    }, this.heartbeatIntervalMs);
    timer.unref();

    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      clearInterval(timer);
      await Promise.allSettled([unlink(claimPath), unlink(heartbeatPath)]);
    };

    try {
      for (;;) {
        if (signal?.aborted)
          throw new MediaResourceError('CANCELLED', 'media work was cancelled');
        const owner = await this.oldestLiveClaim();
        if (owner === token) {
          const [claimInfo, heartbeatInfo] = await Promise.all([
            lstat(claimPath),
            lstat(heartbeatPath),
          ]);
          if (!claimInfo.isFile() || !heartbeatInfo.isFile())
            throw new MediaResourceError(
              'CANCELLED',
              'media host lock claim is invalid',
            );
          await heartbeat();
          return { release };
        }
        await waitForPoll(this.pollIntervalMs, signal);
      }
    } catch (error) {
      await release();
      throw error;
    }
  }

  private async oldestLiveClaim(): Promise<string | null> {
    let names: string[];
    try {
      names = await readdir(this.lockDirectory);
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
    const live: Array<{ token: string; createdAtMs: number }> = [];
    for (const name of names) {
      const match = /^claim-([0-9a-f-]+)\.json$/.exec(name);
      if (!match) continue;
      const token = match[1];
      const claimPath = join(this.lockDirectory, name);
      const heartbeatPath = join(this.lockDirectory, `claim-${token}.hb`);
      const claimInfo = await lstat(claimPath).catch((error: unknown) => {
        if (isMissingFile(error)) return null;
        throw error;
      });
      if (!claimInfo?.isFile() || claimInfo.isSymbolicLink()) continue;
      const heartbeatInfo = await lstat(heartbeatPath).catch(
        (error: unknown) => {
          if (isMissingFile(error)) return null;
          throw error;
        },
      );
      const lastSeenMs = Math.max(
        claimInfo.mtimeMs,
        heartbeatInfo?.isFile() && !heartbeatInfo.isSymbolicLink()
          ? heartbeatInfo.mtimeMs
          : 0,
      );
      const parsed = await this.readClaim(claimPath, token);
      if (await this.isClaimStale(parsed, lastSeenMs)) {
        await Promise.allSettled([unlink(claimPath), unlink(heartbeatPath)]);
        continue;
      }
      live.push({
        token,
        createdAtMs: parsed?.createdAtMs ?? claimInfo.mtimeMs,
      });
    }
    live.sort(
      (left, right) =>
        left.createdAtMs - right.createdAtMs ||
        left.token.localeCompare(right.token),
    );
    return live[0]?.token ?? null;
  }

  private async readClaim(
    claimPath: string,
    expectedToken: string,
  ): Promise<HostClaim | null> {
    try {
      const value = JSON.parse(
        await readFile(claimPath, 'utf8'),
      ) as Partial<HostClaim>;
      if (
        value.token !== expectedToken ||
        typeof value.pid !== 'number' ||
        !Number.isSafeInteger(value.pid) ||
        typeof value.host !== 'string' ||
        typeof value.createdAtMs !== 'number' ||
        !Number.isFinite(value.createdAtMs)
      )
        return null;
      return value as HostClaim;
    } catch {
      return null;
    }
  }

  private async isClaimStale(
    claim: HostClaim | null,
    lastSeenMs: number,
  ): Promise<boolean> {
    if (Date.now() - lastSeenMs > this.staleAfterMs) return true;
    if (!claim) return false;
    if (claim.host === this.host && !this.isProcessAlive(claim.pid))
      return true;
    return false;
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
