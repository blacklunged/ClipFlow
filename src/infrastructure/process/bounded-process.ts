import { spawn } from 'node:child_process';
import {
  MediaResourceError,
  type MediaResourceManager,
} from './media-resources.js';

export type BoundedProcessErrorCode =
  | 'SPAWN_FAILED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'OUTPUT_LIMIT'
  | 'DISK_SPACE_INSUFFICIENT';

export class BoundedProcessError extends Error {
  constructor(
    readonly code: BoundedProcessErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}

export interface BoundedProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  killGraceMs?: number;
  mediaResources?: MediaResourceManager;
  resourcePath?: string;
  minFreeDiskBytes?: number;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
}

export interface BoundedProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: string;
}

function terminateTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    try {
      process.kill(pid, signal);
    } catch {
      /* The process may have already exited. */
    }
  }
}

/** Runs an executable without a shell and kills the whole process tree on stop. */
export function runBoundedProcess(
  command: string,
  args: readonly string[],
  options: BoundedProcessOptions = {},
): Promise<BoundedProcessResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxStdoutBytes = options.maxStdoutBytes ?? 1024 * 1024;
  const maxStderrBytes = options.maxStderrBytes ?? 256 * 1024;
  const killGraceMs = options.killGraceMs ?? 2_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    return Promise.reject(new RangeError('timeoutMs must be positive'));
  if (options.signal?.aborted)
    return Promise.reject(new BoundedProcessError('ABORTED'));

  const start = () =>
    spawnBoundedProcess(command, args, {
      ...options,
      timeoutMs,
      maxStdoutBytes,
      maxStderrBytes,
      killGraceMs,
    });
  if (!options.mediaResources) return start();
  return options.mediaResources
    .run(start, {
      path: options.resourcePath ?? options.cwd ?? process.cwd(),
      signal: options.signal,
      minFreeBytes: options.minFreeDiskBytes,
    })
    .catch((error: unknown) => {
      if (error instanceof MediaResourceError) {
        if (error.code === 'CANCELLED')
          throw new BoundedProcessError('ABORTED');
        throw new BoundedProcessError(error.code, error.message);
      }
      throw error;
    });
}

function spawnBoundedProcess(
  command: string,
  args: readonly string[],
  options: BoundedProcessOptions & {
    timeoutMs: number;
    maxStdoutBytes: number;
    maxStderrBytes: number;
    killGraceMs: number;
  },
): Promise<BoundedProcessResult> {
  const { timeoutMs, maxStdoutBytes, maxStderrBytes, killGraceMs } = options;

  return new Promise((resolve, reject) => {
    let settled = false;
    let stopping: 'TIMEOUT' | 'ABORTED' | 'OUTPUT_LIMIT' | null = null;
    let graceTimer: NodeJS.Timeout | undefined;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const finish = (error: Error | null, result?: BoundedProcessResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      options.signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else if (result) resolve(result);
    };

    const stop = (reason: 'TIMEOUT' | 'ABORTED' | 'OUTPUT_LIMIT') => {
      if (stopping) return;
      stopping = reason;
      terminateTree(child.pid, 'SIGTERM');
      graceTimer = setTimeout(() => {
        terminateTree(child.pid, 'SIGKILL');
      }, killGraceMs);
      graceTimer.unref();
    };

    const onAbort = () => stop('ABORTED');
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutTimer = setTimeout(() => stop('TIMEOUT'), timeoutMs);
    timeoutTimer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxStdoutBytes) {
        stop('OUTPUT_LIMIT');
        return;
      }
      stdout.push(chunk);
      options.onStdout?.(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > maxStderrBytes) {
        stop('OUTPUT_LIMIT');
        return;
      }
      stderr.push(chunk);
      options.onStderr?.(chunk);
    });
    child.once('error', (error) => {
      finish(
        new BoundedProcessError(
          'SPAWN_FAILED',
          `cannot start ${command}: ${error.message}`,
        ),
      );
    });
    child.once('close', (code, signal) => {
      if (stopping) {
        finish(new BoundedProcessError(stopping));
        return;
      }
      finish(null, {
        code,
        signal,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}
