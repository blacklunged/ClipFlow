import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { availableParallelism, freemem } from 'node:os';
import { join, resolve } from 'node:path';
import { positiveInteger } from '../../config.js';
import {
  ClipyyyAsrError,
  type ClipyyyAsrPort,
  type ClipyyyAsrResources,
} from '../../modules/transcription/clipyyy-profile.js';
import {
  BoundedProcessError,
  runBoundedProcess,
} from '../process/bounded-process.js';
import {
  getDefaultMediaResourceManager,
  MediaResourceError,
} from '../process/media-resources.js';
import {
  cleanupOrphanedTemporaryDirectories,
  markTemporaryPathActive,
} from '../process/temporary-artifacts.js';

function resourcesFrom(value: unknown): ClipyyyAsrResources {
  if (typeof value !== 'object' || value === null)
    throw new ClipyyyAsrError('ASR_INVALID_METRICS');
  const metrics = value as Record<string, unknown>;
  const parsed = { ...metrics } as unknown as ClipyyyAsrResources;
  for (const key of ['wallMs', 'cpuMs', 'peakRssBytes', 'diskBytes'] as const) {
    const metric = parsed[key];
    if (!Number.isSafeInteger(metric) || metric < 0)
      throw new ClipyyyAsrError('ASR_INVALID_METRICS');
  }
  return {
    wallMs: parsed.wallMs,
    cpuMs: parsed.cpuMs,
    peakRssBytes: parsed.peakRssBytes,
    diskBytes: parsed.diskBytes,
  };
}

const WORKER_MEMORY_BYTES = 2 * 1024 ** 3;
const RESERVED_MEMORY_BYTES = 512 * 1024 ** 2;
const MIN_FREE_DISK_BYTES = 64 * 1024 ** 2;

async function availableMemoryBytes(): Promise<number> {
  const [host, limit, usage] = await Promise.all(
    [
      '/proc/meminfo',
      '/sys/fs/cgroup/memory.max',
      '/sys/fs/cgroup/memory.current',
    ].map((path) => readFile(path, 'utf8').catch(() => undefined)),
  );
  const available = host?.match(/^MemAvailable:\s+(\d+)\s+kB/m)?.[1];
  const hostBytes =
    available === undefined ? freemem() : Number(available) * 1024;
  const limitBytes = Number(limit?.trim());
  const usageBytes = Number(usage?.trim());
  return Number.isFinite(limitBytes) && Number.isFinite(usageBytes)
    ? Math.max(0, Math.min(hostBytes, limitBytes - usageBytes))
    : hostBytes;
}

export class ClipyyyAsrAdapter implements ClipyyyAsrPort {
  private readonly python: string;
  private readonly wrapper: string;
  private readonly cache: string | null;
  private readonly jobRoot: string;
  private readonly timeoutMs: number;
  private readonly maxParallelChunks: number;
  private readonly maxCpuThreads: number;

  constructor(env: NodeJS.ProcessEnv, jobsDir: string) {
    this.python = resolve(
      env.CLIPFLOW_ASR_PYTHON?.trim() || '/opt/clipyyy/.venv/bin/python',
    );
    this.wrapper = resolve('deploy/clipyyy/transcribe.py');
    this.cache = env.CLIPFLOW_WHISPER_MODEL_DIR?.trim()
      ? resolve(env.CLIPFLOW_WHISPER_MODEL_DIR.trim())
      : null;
    this.jobRoot = resolve(jobsDir, 'asr');
    this.timeoutMs = positiveInteger(
      env.CLIPFLOW_ASR_CHUNK_TIMEOUT_MS,
      10 * 60_000,
      'CLIPFLOW_ASR_CHUNK_TIMEOUT_MS',
      60 * 60_000,
    );
    this.maxParallelChunks = positiveInteger(
      env.CLIPFLOW_ASR_MAX_PARALLEL_CHUNKS,
      4,
      'CLIPFLOW_ASR_MAX_PARALLEL_CHUNKS',
      16,
    );
    this.maxCpuThreads = positiveInteger(
      env.CLIPFLOW_ASR_CPU_THREADS?.trim() || undefined,
      availableParallelism(),
      'CLIPFLOW_ASR_CPU_THREADS',
      256,
    );
  }

  async withChunkWorkers<T>(
    remaining: number,
    signal: AbortSignal,
    run: (workers: number, threadsPerWorker: number) => Promise<T>,
  ): Promise<T> {
    try {
      return await getDefaultMediaResourceManager().run(
        async () => {
          const cpuThreads = Math.min(
            this.maxCpuThreads,
            availableParallelism(),
          );
          const memoryWorkers = Math.floor(
            ((await availableMemoryBytes()) - RESERVED_MEMORY_BYTES) /
              WORKER_MEMORY_BYTES,
          );
          const workers = Math.max(
            1,
            Math.min(
              remaining,
              this.maxParallelChunks,
              Math.floor(cpuThreads / 2),
              memoryWorkers,
            ),
          );
          return run(workers, Math.floor(cpuThreads / workers));
        },
        { path: this.jobRoot, signal, minFreeBytes: MIN_FREE_DISK_BYTES },
      );
    } catch (error) {
      if (error instanceof MediaResourceError)
        throw new ClipyyyAsrError(`ASR_${error.code}`);
      throw error;
    }
  }

  async unavailableReason(): Promise<string | null> {
    try {
      await access(this.python, constants.X_OK);
      await access(this.wrapper, constants.R_OK);
    } catch {
      return 'ASR_RUNTIME_UNAVAILABLE';
    }
    try {
      if (!this.cache) return 'ASR_MODEL_UNAVAILABLE';
      for (const file of [
        'config.json',
        'model.bin',
        'tokenizer.json',
        'vocabulary.txt',
      ])
        if (!(await stat(join(this.cache, file))).isFile())
          return 'ASR_MODEL_UNAVAILABLE';
    } catch {
      return 'ASR_MODEL_UNAVAILABLE';
    }
    return null;
  }

  async transcribe(
    file: string,
    signal: AbortSignal,
    cpuThreads: number,
  ): Promise<{
    response: unknown;
    resources: ClipyyyAsrResources;
  }> {
    const unavailable = await this.unavailableReason();
    if (unavailable || !this.cache)
      throw new ClipyyyAsrError(unavailable ?? 'ASR_MODEL_UNAVAILABLE');
    await mkdir(this.jobRoot, { recursive: true, mode: 0o700 });
    await cleanupOrphanedTemporaryDirectories({
      rootDirectory: this.jobRoot,
      kind: 'job',
    });
    const home = join(this.jobRoot, randomUUID());
    await mkdir(home, { mode: 0o700 });
    const unmark = markTemporaryPathActive(home);
    try {
      const result = await runBoundedProcess(
        this.python,
        ['-I', this.wrapper, resolve(file)],
        {
          cwd: home,
          env: {
            PATH: '/usr/local/bin:/usr/bin:/bin',
            HOME: home,
            TMPDIR: home,
            CLIPYYY_HOME: home,
            CLIPFLOW_WHISPER_MODEL_DIR: this.cache,
            CLIPFLOW_ASR_CPU_THREADS: String(cpuThreads),
            HF_HUB_OFFLINE: '1',
          },
          signal,
          timeoutMs: this.timeoutMs,
          mediaResources: getDefaultMediaResourceManager(),
          resourcePath: home,
          minFreeDiskBytes: MIN_FREE_DISK_BYTES,
          maxStdoutBytes: 1024 * 1024,
          maxStderrBytes: 32 * 1024,
        },
      );
      if (result.code === 78)
        throw new ClipyyyAsrError('ASR_RUNTIME_UNAVAILABLE');
      if (result.code !== 0) throw new ClipyyyAsrError('ASR_PROCESS_FAILED');
      let response: Record<string, unknown>;
      try {
        response = JSON.parse(result.stdout.toString('utf8'));
      } catch {
        throw new ClipyyyAsrError('ASR_INVALID_RESPONSE');
      }
      return { response, resources: resourcesFrom(response?.resources) };
    } catch (error) {
      if (error instanceof BoundedProcessError)
        throw new ClipyyyAsrError(`ASR_${error.code}`);
      throw error;
    } finally {
      try {
        await rm(home, { recursive: true, force: true });
      } finally {
        unmark();
      }
    }
  }
}
