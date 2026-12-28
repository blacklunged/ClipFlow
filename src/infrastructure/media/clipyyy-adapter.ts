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
  type ClipCandidate,
  type ClipCandidateSegment,
  type ClipCost,
  type ClipEngine,
  ClipEngineError,
  type ClipEngineRequest,
  type ClipEngineResult,
  type ClipFramingBox,
  type ClipFramingMap,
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
  whisperSmallDirectory?: string;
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

function structuredTime(value: unknown, field: string): number {
  const seconds = finite(value);
  if (seconds === null || seconds < 0)
    throw new ClipEngineError('INVALID_OUTPUT', field);
  return secondsToMs(seconds);
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0)
    throw new ClipEngineError('INVALID_OUTPUT', field);
  return value as number;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new ClipEngineError('INVALID_OUTPUT', field);
  return value as number;
}

const CANDIDATE_FIELDS = [
  'hook_start_seconds',
  'punchline_start_seconds',
  'last_sentence_end_seconds',
  'sentences',
  'framing',
] as const;

function hasStructuredCandidate(clip: RecordValue): boolean {
  return CANDIDATE_FIELDS.some((field) => Object.hasOwn(clip, field));
}

function parseCandidateSentences(
  value: unknown,
  startMs: number,
  endMs: number,
): ClipCandidateSegment[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new ClipEngineError('INVALID_OUTPUT', 'candidate sentences missing');
  const sentences: ClipCandidateSegment[] = [];
  let previousEnd = -1;
  for (const [index, item] of value.entries()) {
    const sentence = record(item);
    if (!sentence)
      throw new ClipEngineError(
        'INVALID_OUTPUT',
        `candidate sentence ${index} invalid`,
      );
    if (
      Object.keys(sentence).some(
        (key) => !['start_seconds', 'end_seconds', 'text'].includes(key),
      )
    )
      throw new ClipEngineError(
        'INVALID_OUTPUT',
        `candidate sentence ${index} has unexpected fields`,
      );
    const sentenceStart = structuredTime(
      sentence.start_seconds,
      `candidate sentence ${index} start`,
    );
    const sentenceEnd = structuredTime(
      sentence.end_seconds,
      `candidate sentence ${index} end`,
    );
    const sentenceText = text(sentence.text);
    if (
      sentenceStart < startMs ||
      sentenceEnd <= sentenceStart ||
      sentenceEnd > endMs ||
      sentenceStart < previousEnd ||
      !sentenceText
    )
      throw new ClipEngineError(
        'INVALID_OUTPUT',
        `candidate sentence ${index} invalid`,
      );
    sentences.push({
      startMs: sentenceStart,
      endMs: sentenceEnd,
      text: sentenceText,
    });
    previousEnd = sentenceEnd;
  }
  return sentences;
}

function parseFraming(
  value: unknown,
  startMs: number,
  endMs: number,
): ClipFramingMap {
  const framing = record(value);
  if (!framing)
    throw new ClipEngineError('INVALID_OUTPUT', 'candidate framing missing');
  if (
    framing.mode !== 'face' &&
    framing.mode !== 'center' &&
    framing.mode !== 'manual'
  )
    throw new ClipEngineError('INVALID_OUTPUT', 'candidate framing mode');
  const sourceWidth = positiveInteger(
    framing.source_width,
    'candidate framing source_width',
  );
  const sourceHeight = positiveInteger(
    framing.source_height,
    'candidate framing source_height',
  );
  if (!Array.isArray(framing.boxes) || framing.boxes.length === 0)
    throw new ClipEngineError('INVALID_OUTPUT', 'candidate framing boxes');
  const boxes: ClipFramingBox[] = [];
  let previousStart = -1;
  for (const [index, item] of framing.boxes.entries()) {
    const box = record(item);
    if (!box)
      throw new ClipEngineError(
        'INVALID_OUTPUT',
        `candidate framing box ${index}`,
      );
    if (
      Object.keys(box).some(
        (key) => !['at_seconds', 'x', 'y', 'width', 'height'].includes(key),
      )
    )
      throw new ClipEngineError(
        'INVALID_OUTPUT',
        `candidate framing box ${index} has unexpected fields`,
      );
    const atMs = structuredTime(
      box.at_seconds,
      `candidate framing box ${index} time`,
    );
    const x = nonNegativeInteger(box.x, `candidate framing box ${index} x`);
    const y = nonNegativeInteger(box.y, `candidate framing box ${index} y`);
    const width = positiveInteger(
      box.width,
      `candidate framing box ${index} width`,
    );
    const height = positiveInteger(
      box.height,
      `candidate framing box ${index} height`,
    );
    if (
      atMs < startMs ||
      atMs >= endMs ||
      atMs <= previousStart ||
      x + width > sourceWidth ||
      y + height > sourceHeight
    )
      throw new ClipEngineError(
        'INVALID_OUTPUT',
        `candidate framing box ${index} invalid`,
      );
    boxes.push({ startMs: atMs, x, y, width, height });
    previousStart = atMs;
  }
  return {
    mode: framing.mode,
    sourceWidth,
    sourceHeight,
    boxes,
  };
}

function parseCandidate(
  clip: RecordValue,
  startMs: number,
  endMs: number,
  fallbackTitle: string,
  index: number,
): ClipCandidate {
  const id = text(clip.id);
  const rank = positiveInteger(clip.rank, `candidate ${index} rank`);
  const hookStartMs = structuredTime(
    clip.hook_start_seconds,
    `candidate ${index} hook`,
  );
  const punchlineStartMs = structuredTime(
    clip.punchline_start_seconds,
    `candidate ${index} punchline`,
  );
  const lastSentenceEndMs = structuredTime(
    clip.last_sentence_end_seconds,
    `candidate ${index} last sentence end`,
  );
  const sentences = parseCandidateSentences(clip.sentences, startMs, endMs);
  const framing = parseFraming(clip.framing, startMs, endMs);
  if (
    !id ||
    hookStartMs < startMs ||
    hookStartMs >= punchlineStartMs ||
    punchlineStartMs > lastSentenceEndMs ||
    lastSentenceEndMs > endMs ||
    lastSentenceEndMs !== sentences.at(-1)?.endMs
  )
    throw new ClipEngineError('INVALID_OUTPUT', `candidate ${index} invalid`);
  return {
    id,
    rank,
    startMs,
    hookStartMs,
    punchlineStartMs,
    lastSentenceEndMs,
    endMs,
    title: text(clip.title) ?? fallbackTitle,
    sentences,
    framing,
  };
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
    const candidateEntries: Array<{
      clip: RecordValue;
      startMs: number;
      endMs: number;
      title: string;
      index: number;
    }> = [];
    let structuredSeen = false;
    let legacySeen = false;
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
      const title = text(clip.title) ?? `Clip ${index + 1}`;
      const clipId = text(clip.id);
      const rank =
        Number.isSafeInteger(clip.rank) && (clip.rank as number) > 0
          ? (clip.rank as number)
          : undefined;
      clips.push({
        ...(clipId ? { id: clipId } : {}),
        ...(rank ? { rank } : {}),
        filePath: resolved,
        title,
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
      if (hasStructuredCandidate(clip)) {
        structuredSeen = true;
        candidateEntries.push({ clip, startMs, endMs, title, index });
      } else {
        legacySeen = true;
      }
    }
    if (!clips.length)
      throw new ClipEngineError(
        'FAILED',
        failed.join('; ') || 'clipyyy returned no ready clips',
      );
    if (structuredSeen && legacySeen)
      throw new ClipEngineError(
        'INVALID_OUTPUT',
        'structured and legacy clip fields are mixed',
      );
    const candidates = structuredSeen
      ? candidateEntries.map((item) =>
          parseCandidate(
            item.clip,
            item.startMs,
            item.endMs,
            item.title,
            item.index,
          ),
        )
      : [];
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
      candidates,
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
    env.CLIPYYY_WHISPER_MODEL =
      request.whisperModel === 'small'
        ? this.options.whisperSmallDirectory || request.whisperModel
        : request.whisperModel;
    if (this.options.openRouterApiKey)
      env.OPENROUTER_API_KEY = this.options.openRouterApiKey;
    return env;
  }
}
