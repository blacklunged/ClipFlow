import {
  lstat,
  mkdir,
  realpath,
  stat,
  symlink,
  utimes,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import {
  CLIPYYY_REVISION,
  type ClipCost,
  type ClipEngine,
  ClipEngineError,
  type ClipEngineRequest,
  type ClipEngineResult,
  isAllowedClipModel,
  type ProducedClip,
} from '../../modules/sources/clip-production.js';
import {
  BoundedProcessError,
  runBoundedProcess,
} from '../process/bounded-process.js';
import {
  getDefaultMediaResourceManager,
  MediaResourceError,
  type MediaResourceManager,
} from '../process/media-resources.js';
import {
  cleanupOrphanedTemporaryDirectories,
  markTemporaryPathActive,
} from '../process/temporary-artifacts.js';

export interface ClipyyyAdapterOptions {
  binaryPath?: string;
  openRouterApiKey?: string;
  timeoutMs?: number;
  versionTimeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  maxFileBytes?: number;
  killGraceMs?: number;
  minFreeDiskBytes?: number;
  resources?: MediaResourceManager;
}

const INHERITED_ENV = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'TZ',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'DENO_DIR',
  'DENO_INSTALL',
  'XDG_CACHE_HOME',
] as const;

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function secondsToMs(value: number): number {
  const milliseconds = Math.round(value * 1000);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0)
    throw new ClipEngineError('INVALID_OUTPUT', 'invalid clip time');
  return milliseconds;
}

function redact(value: string, secret: string | undefined): string {
  return secret ? value.replaceAll(secret, '[REDACTED]') : value;
}

/** Invokes the pinned clipyyy CLI as a bounded child process with an isolated home. */
export class ClipyyyAdapter implements ClipEngine {
  private readonly binaryPath: string;
  private readonly timeoutMs: number;
  private readonly versionTimeoutMs: number;
  private readonly maxStdoutBytes: number;
  private readonly maxStderrBytes: number;
  private readonly maxFileBytes: number;
  private readonly killGraceMs: number;
  private readonly minFreeDiskBytes?: number;
  private readonly resources: MediaResourceManager;
  private versionPromise?: Promise<string>;

  constructor(private readonly options: ClipyyyAdapterOptions = {}) {
    this.binaryPath =
      options.binaryPath ?? process.env.CLIPFLOW_CLIPYYY_BIN ?? 'clipyyy';
    this.timeoutMs = options.timeoutMs ?? 30 * 60_000;
    this.versionTimeoutMs = options.versionTimeoutMs ?? 10_000;
    this.maxStdoutBytes = options.maxStdoutBytes ?? 2 * 1024 * 1024;
    this.maxStderrBytes = options.maxStderrBytes ?? 1024 * 1024;
    this.maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024 * 1024;
    this.killGraceMs = options.killGraceMs ?? 5_000;
    this.minFreeDiskBytes = options.minFreeDiskBytes;
    this.resources = options.resources ?? getDefaultMediaResourceManager();
  }

  async produce(request: ClipEngineRequest): Promise<ClipEngineResult> {
    if (!isAllowedClipModel(request.model))
      throw new ClipEngineError('FORBIDDEN_MODEL', request.model);
    const releaseActive = markTemporaryPathActive(request.jobDirectory);
    try {
      return await this.resources.run(() => this.produceAdmitted(request), {
        path: request.jobDirectory,
        signal: request.signal,
        minFreeBytes: this.minFreeDiskBytes,
      });
    } catch (error) {
      if (error instanceof MediaResourceError) {
        if (error.code === 'CANCELLED')
          throw new ClipEngineError('CANCELLED', 'clipyyy was cancelled');
        throw new ClipEngineError('OUTPUT_LIMIT', 'DISK_SPACE_INSUFFICIENT');
      }
      throw error;
    } finally {
      releaseActive();
    }
  }

  private async produceAdmitted(
    request: ClipEngineRequest,
  ): Promise<ClipEngineResult> {
    const version = await this.version(request.signal);
    const homeDirectory = join(request.jobDirectory, 'clipyyy-home');
    const outputDirectory = join(request.jobDirectory, 'output');
    await cleanupOrphanedTemporaryDirectories({
      rootDirectory: dirname(request.jobDirectory),
      kind: 'job',
      protectedPaths: [request.jobDirectory],
    });
    await mkdir(homeDirectory, { recursive: true, mode: 0o700 });
    await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
    await this.linkModelCache(homeDirectory, request.modelCacheDirectory);
    const env = this.childEnvironment(request, homeDirectory);
    const args = [
      'clip',
      request.sourcePath,
      '--count',
      String(request.count),
      '--min',
      String(request.minSeconds),
      '--max',
      String(request.maxSeconds),
      '--aspect',
      request.aspect,
      '--language',
      request.language,
      '--model',
      request.model,
      '--json',
      '--out',
      outputDirectory,
    ];
    let result: Awaited<ReturnType<typeof runBoundedProcess>>;
    try {
      result = await runBoundedProcess(this.binaryPath, args, {
        cwd: request.jobDirectory,
        env,
        timeoutMs: this.timeoutMs,
        signal: request.signal,
        maxStdoutBytes: this.maxStdoutBytes,
        maxStderrBytes: this.maxStderrBytes,
        killGraceMs: this.killGraceMs,
        mediaResources: this.resources,
        resourcePath: request.jobDirectory,
      });
    } catch (error) {
      if (error instanceof BoundedProcessError) {
        if (error.code === 'SPAWN_FAILED')
          throw new ClipEngineError('NOT_INSTALLED', error.message);
        if (error.code === 'TIMEOUT')
          throw new ClipEngineError('TIMEOUT', 'clipyyy timed out');
        if (error.code === 'ABORTED')
          throw new ClipEngineError('CANCELLED', 'clipyyy was cancelled');
        if (error.code === 'OUTPUT_LIMIT')
          throw new ClipEngineError('OUTPUT_LIMIT', 'clipyyy output limit');
        if (error.code === 'DISK_SPACE_INSUFFICIENT')
          throw new ClipEngineError('OUTPUT_LIMIT', 'DISK_SPACE_INSUFFICIENT');
      }
      throw error;
    }
    const stderr = redact(result.stderr, this.options.openRouterApiKey);
    if (result.code !== 0) {
      throw new ClipEngineError(
        'FAILED',
        `clipyyy exit ${result.code}`,
        stderr.slice(-1500),
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(result.stdout.toString('utf8'));
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'invalid JSON';
      throw new ClipEngineError(
        'INVALID_OUTPUT',
        redact(detail, this.options.openRouterApiKey),
      );
    }
    const parsedResult = await this.parseResult(
      payload,
      request,
      outputDirectory,
      version,
    );
    const completedAt = new Date();
    await utimes(request.jobDirectory, completedAt, completedAt).catch(
      () => undefined,
    );
    return parsedResult;
  }

  private async parseResult(
    value: unknown,
    request: ClipEngineRequest,
    outputDirectory: string,
    version: string,
  ): Promise<ClipEngineResult> {
    const payload = record(value);
    if (!payload)
      throw new ClipEngineError('INVALID_OUTPUT', 'root is not JSON object');
    if (payload.status !== 'completed') {
      const detail = text(payload.error) ?? `status ${String(payload.status)}`;
      throw new ClipEngineError('FAILED', detail);
    }
    const runId = text(payload.run_id);
    if (!runId) throw new ClipEngineError('INVALID_OUTPUT', 'run_id missing');
    const reportedModel =
      text(payload.model) ?? text(record(payload.select)?.model);
    let model = request.model;
    if (reportedModel !== null) {
      if (!isAllowedClipModel(reportedModel))
        throw new ClipEngineError('FORBIDDEN_MODEL', reportedModel);
      model = reportedModel;
    }
    const rawClips = Array.isArray(payload.clips) ? payload.clips : null;
    if (!rawClips) throw new ClipEngineError('INVALID_OUTPUT', 'clips missing');
    const outputReal = await realpath(outputDirectory);
    const clips: ProducedClip[] = [];
    const failed: string[] = [];
    for (const [index, item] of rawClips.entries()) {
      const clip = record(item);
      if (!clip)
        throw new ClipEngineError('INVALID_OUTPUT', `clip ${index} invalid`);
      if (clip.status !== 'ready') {
        failed.push(text(clip.error) ?? `clip ${index} not ready`);
        continue;
      }
      const file = text(clip.file);
      if (!file)
        throw new ClipEngineError(
          'INVALID_OUTPUT',
          `clip ${index} has no file`,
        );
      const candidate = isAbsolute(file) ? file : join(outputDirectory, file);
      const fileInfo = await lstat(candidate).catch(() => null);
      if (!fileInfo?.isFile() || fileInfo.isSymbolicLink())
        throw new ClipEngineError('UNSAFE_OUTPUT_PATH', file);
      const resolved = await realpath(candidate);
      const relativePath = relative(outputReal, resolved);
      if (
        !relativePath ||
        relativePath.startsWith('..') ||
        isAbsolute(relativePath)
      )
        throw new ClipEngineError('UNSAFE_OUTPUT_PATH', file);
      if (!resolved.toLowerCase().endsWith('.mp4'))
        throw new ClipEngineError('UNSAFE_OUTPUT_PATH', 'result is not MP4');
      const size = (await stat(resolved)).size;
      if (size <= 0 || size > this.maxFileBytes)
        throw new ClipEngineError(
          'OUTPUT_LIMIT',
          'result file size is invalid',
        );
      const startSeconds = finite(clip.start_seconds);
      const endSeconds = finite(clip.end_seconds);
      if (
        startSeconds === null ||
        endSeconds === null ||
        startSeconds < 0 ||
        endSeconds <= startSeconds
      )
        throw new ClipEngineError('INVALID_OUTPUT', 'clip boundaries invalid');
      const startMs = secondsToMs(startSeconds);
      const endMs = secondsToMs(endSeconds);
      const durationMs = endMs - startMs;
      if (durationMs <= 0)
        throw new ClipEngineError('INVALID_OUTPUT', 'clip duration invalid');
      clips.push({
        filePath: resolved,
        title: text(clip.title) ?? `Clip ${index + 1}`,
        postTitle: text(clip.post_title) ?? '',
        caption: text(clip.caption) ?? '',
        hashtags: Array.isArray(clip.hashtags)
          ? clip.hashtags.filter(
              (tag): tag is string => typeof tag === 'string',
            )
          : [],
        startMs,
        endMs,
        durationMs,
      });
    }
    if (!clips.length)
      throw new ClipEngineError(
        'FAILED',
        failed.join('; ') || 'clipyyy returned no ready clips',
      );
    const costValue = finite(payload.cost_usd);
    const cost: ClipCost =
      costValue !== null && costValue >= 0
        ? { status: 'reported', usd: costValue }
        : { status: 'unknown' };
    return {
      engine: { name: 'clipyyy', version, revision: CLIPYYY_REVISION },
      runId,
      requestedModel: request.model,
      model,
      provider:
        text(payload.provider) ?? text(payload.actual_provider) ?? 'unknown',
      cost,
      clips,
    };
  }

  private async version(signal?: AbortSignal): Promise<string> {
    if (this.versionPromise) return this.versionPromise;
    const pending = this.loadVersion(signal).catch((error: unknown) => {
      this.versionPromise = undefined;
      throw error;
    });
    this.versionPromise = pending;
    return pending;
  }

  private async loadVersion(signal?: AbortSignal): Promise<string> {
    let result: Awaited<ReturnType<typeof runBoundedProcess>>;
    try {
      result = await runBoundedProcess(this.binaryPath, ['--version'], {
        timeoutMs: this.versionTimeoutMs,
        signal,
        maxStdoutBytes: 16 * 1024,
        maxStderrBytes: 16 * 1024,
        killGraceMs: this.killGraceMs,
      });
    } catch (error) {
      if (error instanceof BoundedProcessError) {
        if (error.code === 'SPAWN_FAILED')
          throw new ClipEngineError('NOT_INSTALLED', error.message);
        if (error.code === 'TIMEOUT')
          throw new ClipEngineError('TIMEOUT', 'clipyyy version timeout');
        if (error.code === 'ABORTED') throw new ClipEngineError('CANCELLED');
      }
      throw error;
    }
    if (result.code !== 0)
      throw new ClipEngineError(
        'FAILED',
        'clipyyy --version failed',
        redact(result.stderr, this.options.openRouterApiKey).slice(-500),
      );
    const output = result.stdout.toString('utf8').trim();
    const version = output.split(/\s+/).pop();
    if (!version) throw new ClipEngineError('INVALID_OUTPUT', 'empty version');
    return version;
  }

  private async linkModelCache(
    homeDirectory: string,
    modelCacheDirectory: string,
  ): Promise<void> {
    await mkdir(modelCacheDirectory, { recursive: true, mode: 0o700 });
    try {
      await symlink(modelCacheDirectory, join(homeDirectory, 'models'), 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  private childEnvironment(
    request: ClipEngineRequest,
    homeDirectory: string,
  ): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of INHERITED_ENV) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    env.CLIPYYY_HOME = homeDirectory;
    env.CLIPYYY_LLM_PROVIDER = 'openrouter';
    env.CLIPYYY_LLM_MODEL = request.model;
    env.CLIPYYY_WHISPER_MODEL = request.whisperModel;
    if (this.options.openRouterApiKey)
      env.OPENROUTER_API_KEY = this.options.openRouterApiKey;
    return env;
  }
}
