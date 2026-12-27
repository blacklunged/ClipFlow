import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  ClipyyyAsrError,
  type ClipyyyAsrPort,
  type ClipyyyAsrResources,
} from '../../modules/transcription/clipyyy-profile.js';
import {
  BoundedProcessError,
  runBoundedProcess,
} from '../process/bounded-process.js';
import { getDefaultMediaResourceManager } from '../process/media-resources.js';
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

export class ClipyyyAsrAdapter implements ClipyyyAsrPort {
  private readonly python: string;
  private readonly wrapper: string;
  private readonly cache: string | null;
  private readonly jobRoot: string;

  constructor(env: NodeJS.ProcessEnv, jobsDir: string) {
    this.python = resolve(
      env.CLIPFLOW_ASR_PYTHON?.trim() || '/opt/clipyyy/.venv/bin/python',
    );
    this.wrapper = resolve('deploy/clipyyy/transcribe.py');
    this.cache = env.CLIPFLOW_WHISPER_MODEL_DIR?.trim()
      ? resolve(env.CLIPFLOW_WHISPER_MODEL_DIR.trim())
      : null;
    this.jobRoot = resolve(jobsDir, 'asr');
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
            HF_HUB_OFFLINE: '1',
          },
          signal,
          timeoutMs: 180_000,
          mediaResources: getDefaultMediaResourceManager(),
          resourcePath: home,
          minFreeDiskBytes: 64 * 1024 * 1024,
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
