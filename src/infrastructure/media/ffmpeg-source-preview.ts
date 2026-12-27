import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeFrameIndex,
  encodeFrameIndex,
  type FrameIndex,
  FrameIndexError,
  FrameTimelineAccumulator,
  parseFrameTimestampLine,
} from '../../modules/sources/previews/frame-index.js';
import { PreviewError } from '../../modules/sources/previews/preview-error.js';
import {
  type FrameExtractionRequest,
  type PreviewSource,
  type SourceFrameMedia,
  type TemporaryPreviewFile,
  validateSourcePath,
} from '../../modules/sources/previews/preview-media.js';
import {
  getDefaultMediaResourceManager,
  MediaResourceError,
  type MediaResourceManager,
} from '../process/media-resources.js';

export type PreviewProcessErrorCode =
  | 'SPAWN_FAILED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'OUTPUT_LIMIT'
  | 'DISK_SPACE_INSUFFICIENT';

export class PreviewProcessError extends Error {
  constructor(
    readonly code: PreviewProcessErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}

export interface PreviewProcessOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly captureStdout?: boolean;
  readonly stdoutFile?: string;
  readonly onStdout?: (chunk: Buffer) => void;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly killGraceMs?: number;
  readonly mediaResources?: MediaResourceManager;
  readonly resourcePath?: string;
  readonly minFreeDiskBytes?: number;
}

export interface PreviewProcessResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly stdoutBytes: number;
}

export type PreviewProcessRunner = (
  command: string,
  args: readonly string[],
  options?: PreviewProcessOptions,
) => Promise<PreviewProcessResult>;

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

export async function runPreviewProcess(
  command: string,
  args: readonly string[],
  options: PreviewProcessOptions = {},
): Promise<PreviewProcessResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxStdoutBytes = options.maxStdoutBytes ?? 2 * 1024 * 1024;
  const maxStderrBytes = options.maxStderrBytes ?? 256 * 1024;
  const killGraceMs = options.killGraceMs ?? 2_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new RangeError('timeoutMs must be positive');
  if (!Number.isSafeInteger(maxStdoutBytes) || maxStdoutBytes < 0)
    throw new RangeError('maxStdoutBytes must be nonnegative');
  if (!Number.isSafeInteger(maxStderrBytes) || maxStderrBytes < 0)
    throw new RangeError('maxStderrBytes must be nonnegative');
  if (options.signal?.aborted) throw new PreviewProcessError('ABORTED');

  const execute = () =>
    executePreviewProcess(command, args, {
      ...options,
      timeoutMs,
      maxStdoutBytes,
      maxStderrBytes,
      killGraceMs,
    });
  if (!options.mediaResources) return execute();
  try {
    return await options.mediaResources.run(execute, {
      path: options.resourcePath ?? options.cwd ?? process.cwd(),
      signal: options.signal,
      minFreeBytes: options.minFreeDiskBytes,
    });
  } catch (error) {
    if (error instanceof PreviewProcessError) throw error;
    if (error instanceof MediaResourceError) {
      if (error.code === 'CANCELLED')
        throw new PreviewProcessError('ABORTED', error.message);
      throw new PreviewProcessError(error.code, error.message);
    }
    throw error;
  }
}

async function executePreviewProcess(
  command: string,
  args: readonly string[],
  options: PreviewProcessOptions & {
    timeoutMs: number;
    maxStdoutBytes: number;
    maxStderrBytes: number;
    killGraceMs: number;
  },
): Promise<PreviewProcessResult> {
  const { timeoutMs, maxStdoutBytes, maxStderrBytes, killGraceMs } = options;
  const stdoutFile = options.stdoutFile
    ? await open(options.stdoutFile, 'wx', 0o600)
    : null;
  let child: ReturnType<typeof spawn> | undefined;
  let stopReason: PreviewProcessErrorCode | null = null;
  let graceTimer: NodeJS.Timeout | undefined;

  const stop = (reason: PreviewProcessErrorCode) => {
    if (stopReason) return;
    stopReason = reason;
    terminateTree(child?.pid, 'SIGTERM');
    graceTimer = setTimeout(
      () => terminateTree(child?.pid, 'SIGKILL'),
      killGraceMs,
    );
    graceTimer.unref();
  };

  try {
    child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const timeoutTimer = setTimeout(() => stop('TIMEOUT'), timeoutMs);
    timeoutTimer.unref();
    const onAbort = () => stop('ABORTED');
    options.signal?.addEventListener('abort', onAbort, { once: true });

    let spawnError: Error | null = null;
    const terminal = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      child?.once('error', (error) => {
        spawnError = error;
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        reject(
          new PreviewProcessError(
            'SPAWN_FAILED',
            `cannot start ${command}: ${error.message}`,
          ),
        );
      });
      child?.once('close', (code, signal) => {
        if (spawnError) return;
        resolve({ code, signal });
      });
    });

    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stdoutTask = (async () => {
      for await (const raw of child?.stdout ?? []) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxStdoutBytes) {
          stop('OUTPUT_LIMIT');
          break;
        }
        if (stdoutFile) await stdoutFile.write(chunk);
        if (options.captureStdout ?? true) stdoutChunks.push(chunk);
        options.onStdout?.(chunk);
      }
    })();

    let stderrBytes = 0;
    const stderrChunks: Buffer[] = [];
    const stderrTask = (async () => {
      for await (const raw of child?.stderr ?? []) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        stderrBytes += chunk.byteLength;
        if (stderrBytes > maxStderrBytes) {
          stop('OUTPUT_LIMIT');
          break;
        }
        stderrChunks.push(chunk);
      }
    })();

    const settled = await Promise.allSettled([
      terminal,
      stdoutTask,
      stderrTask,
    ]);
    clearTimeout(timeoutTimer);
    options.signal?.removeEventListener('abort', onAbort);

    if (stdoutFile) {
      await stdoutFile.sync().catch(() => undefined);
      await stdoutFile.close().catch(() => undefined);
    }
    if (stopReason) throw new PreviewProcessError(stopReason);
    const failed = settled.find((item) => item.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
    const terminalResult = settled[0];
    if (terminalResult?.status !== 'fulfilled')
      throw new PreviewProcessError('SPAWN_FAILED');
    return {
      ...terminalResult.value,
      stdout: Buffer.concat(stdoutChunks),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
      stdoutBytes,
    };
  } finally {
    if (graceTimer) clearTimeout(graceTimer);
    if (stdoutFile) await stdoutFile.close().catch(() => undefined);
  }
}

function imageScaleFilter(maxWidth: number, maxHeight: number | null): string {
  if (maxHeight === null) return `scale=w='min(${maxWidth},iw)':h=-2`;
  return `scale=w='min(${maxWidth},iw)':h='min(${maxHeight},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
}

function isJpeg(bytes: Buffer): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

export interface FfmpegSourcePreviewOptions {
  readonly ffmpegBinary?: string;
  readonly ffprobeBinary?: string;
  readonly ffmpegTimeoutMs?: number;
  readonly ffprobeTimeoutMs?: number;
  readonly processRunner?: PreviewProcessRunner;
  readonly resources?: MediaResourceManager;
  readonly maxRawIndexBytes?: number;
  readonly maxIndexFrames?: number;
  readonly maxFrameBytes?: number;
  readonly tempDirectory?: string;
}

export class FfmpegSourcePreview implements SourceFrameMedia {
  readonly extractorVersion = 'source-vfr-frames-v1';
  private readonly ffmpegBinary: string;
  private readonly ffprobeBinary: string;
  private readonly ffmpegTimeoutMs: number;
  private readonly ffprobeTimeoutMs: number;
  private readonly processRunner: PreviewProcessRunner;
  private readonly resources: MediaResourceManager;
  private readonly maxRawIndexBytes: number;
  private readonly maxIndexFrames: number;
  private readonly maxFrameBytes: number;
  private readonly tempDirectory: string;

  constructor(options: FfmpegSourcePreviewOptions = {}) {
    this.ffmpegBinary =
      options.ffmpegBinary ?? process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg';
    this.ffprobeBinary =
      options.ffprobeBinary ?? process.env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe';
    this.ffmpegTimeoutMs = options.ffmpegTimeoutMs ?? 60_000;
    this.ffprobeTimeoutMs = options.ffprobeTimeoutMs ?? 30_000;
    this.processRunner = options.processRunner ?? runPreviewProcess;
    this.resources = options.resources ?? getDefaultMediaResourceManager();
    this.maxRawIndexBytes = options.maxRawIndexBytes ?? 64 * 1024 * 1024;
    this.maxIndexFrames = options.maxIndexFrames ?? 1_000_000;
    this.maxFrameBytes = options.maxFrameBytes ?? 2 * 1024 * 1024;
    this.tempDirectory = options.tempDirectory ?? tmpdir();
  }

  async readFrameIndex(
    source: PreviewSource,
    signal?: AbortSignal,
  ): Promise<FrameIndex> {
    await this.assertLocalSource(source);
    const directory = await mkdtemp(
      join(this.tempDirectory, 'clipflow-preview-'),
    );
    const rawPath = join(directory, 'frame-times.txt');
    try {
      let result: PreviewProcessResult;
      try {
        result = await this.processRunner(
          this.ffprobeBinary,
          [
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-show_frames',
            '-show_entries',
            'frame=best_effort_timestamp_time',
            '-of',
            'default=noprint_wrappers=1:nokey=1',
            source.storageKey,
          ],
          {
            timeoutMs: this.ffprobeTimeoutMs,
            signal,
            captureStdout: false,
            stdoutFile: rawPath,
            maxStdoutBytes: this.maxRawIndexBytes,
            maxStderrBytes: 64 * 1024,
            mediaResources: this.resources,
            resourcePath: source.storageKey,
          },
        );
      } catch (error) {
        this.rethrowProcessError(error, signal, 'FRAME_EXTRACTION_FAILED');
      }
      if (result.code !== 0) throw new PreviewError('FRAME_EXTRACTION_FAILED');
      return await this.parseFrameIndexFile(rawPath);
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  async extractFrame(
    request: FrameExtractionRequest,
  ): Promise<TemporaryPreviewFile> {
    await this.assertLocalSource(request.source);
    const directory = await mkdtemp(
      join(this.tempDirectory, 'clipflow-preview-'),
    );
    const outputPath = join(directory, 'frame.jpg');
    let disposed = false;
    const cleanup = async () => {
      if (disposed) return;
      disposed = true;
      await rm(directory, { recursive: true, force: true });
    };
    try {
      const targetSeconds = Math.max(
        0,
        request.frame.rawTimestampUs / 1_000_000,
      );
      const seekStart = Math.max(0, targetSeconds - 2);
      const low = Math.max(0, targetSeconds - 0.0005).toFixed(6);
      const high = (targetSeconds + 0.0005).toFixed(6);
      const filter = `select='between(t,${low},${high})',${imageScaleFilter(request.maxWidth, request.maxHeight)}`;
      let result: PreviewProcessResult;
      try {
        result = await this.processRunner(
          this.ffmpegBinary,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            '-y',
            '-ss',
            seekStart.toFixed(6),
            '-copyts',
            '-i',
            request.source.storageKey,
            '-vf',
            filter,
            '-fps_mode',
            'vfr',
            '-frames:v',
            '1',
            '-an',
            '-sn',
            '-dn',
            '-q:v',
            '3',
            '-f',
            'image2',
            '-vcodec',
            'mjpeg',
            outputPath,
          ],
          {
            timeoutMs: this.ffmpegTimeoutMs,
            signal: request.signal,
            captureStdout: false,
            maxStdoutBytes: 0,
            maxStderrBytes: 64 * 1024,
            mediaResources: this.resources,
            resourcePath: request.source.storageKey,
          },
        );
      } catch (error) {
        this.rethrowProcessError(
          error,
          request.signal,
          'FRAME_EXTRACTION_FAILED',
        );
      }
      if (result.code !== 0) throw new PreviewError('FRAME_EXTRACTION_FAILED');
      const info = await stat(outputPath).catch(() => null);
      if (!info?.isFile() || info.size < 4 || info.size > this.maxFrameBytes)
        throw new PreviewError('FRAME_EXTRACTION_FAILED');
      const header = await readBytes(outputPath, 4);
      if (!isJpeg(header)) throw new PreviewError('FRAME_EXTRACTION_FAILED');
      const dimensions = await this.probeImageDimensions(
        outputPath,
        request.signal,
      );
      return {
        filePath: outputPath,
        width: dimensions.width,
        height: dimensions.height,
        mediaType: 'image/jpeg',
        cleanup,
      };
    } catch (error) {
      await cleanup().catch(() => undefined);
      throw error;
    }
  }

  private async parseFrameIndexFile(filePath: string): Promise<FrameIndex> {
    const accumulator = new FrameTimelineAccumulator(this.maxIndexFrames);
    let pending = '';
    try {
      for await (const raw of createReadStream(filePath)) {
        pending += Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        for (const line of lines) {
          const seconds = parseFrameTimestampLine(line);
          if (seconds !== null) accumulator.addSeconds(seconds);
        }
      }
      const seconds = parseFrameTimestampLine(pending);
      if (seconds !== null) accumulator.addSeconds(seconds);
      const index = accumulator.finish();
      const roundTrip = decodeFrameIndex(
        encodeFrameIndex(index, this.maxIndexFrames),
        this.maxIndexFrames,
      );
      return roundTrip;
    } catch (error) {
      if (
        error instanceof FrameIndexError &&
        error.code === 'FRAME_INDEX_LIMIT_EXCEEDED'
      )
        throw new PreviewError('FRAME_INDEX_LIMIT_EXCEEDED');
      if (error instanceof PreviewError) throw error;
      throw new PreviewError('FRAME_EXTRACTION_FAILED');
    }
  }

  private async probeImageDimensions(
    filePath: string,
    signal?: AbortSignal,
  ): Promise<{ width: number; height: number }> {
    let result: PreviewProcessResult;
    try {
      result = await this.processRunner(
        this.ffprobeBinary,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=width,height',
          '-of',
          'json',
          filePath,
        ],
        {
          timeoutMs: this.ffprobeTimeoutMs,
          signal,
          captureStdout: true,
          maxStdoutBytes: 64 * 1024,
          maxStderrBytes: 64 * 1024,
          mediaResources: this.resources,
          resourcePath: filePath,
        },
      );
    } catch (error) {
      this.rethrowProcessError(error, signal, 'FRAME_EXTRACTION_FAILED');
    }
    if (result.code !== 0) throw new PreviewError('FRAME_EXTRACTION_FAILED');
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout.toString('utf8'));
    } catch {
      throw new PreviewError('FRAME_EXTRACTION_FAILED');
    }
    const streams =
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { streams?: unknown }).streams)
        ? (parsed as { streams: unknown[] }).streams
        : [];
    const first = streams[0];
    if (!first || typeof first !== 'object')
      throw new PreviewError('FRAME_EXTRACTION_FAILED');
    const width = (first as { width?: unknown }).width;
    const height = (first as { height?: unknown }).height;
    if (
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width <= 0 ||
      height <= 0
    )
      throw new PreviewError('FRAME_EXTRACTION_FAILED');
    return { width, height };
  }

  private async assertLocalSource(source: PreviewSource): Promise<void> {
    try {
      validateSourcePath(source);
    } catch {
      throw new PreviewError('SOURCE_NOT_FOUND');
    }
    const info = await stat(source.storageKey).catch(() => null);
    if (!info?.isFile()) throw new PreviewError('SOURCE_NOT_FOUND');
  }

  private rethrowProcessError(
    error: unknown,
    signal: AbortSignal | undefined,
    fallback: 'FRAME_EXTRACTION_FAILED',
  ): never {
    if (error instanceof PreviewError) throw error;
    if (signal?.aborted) throw new PreviewError('ABORTED');
    if (error instanceof PreviewProcessError && error.code === 'ABORTED')
      throw new PreviewError('ABORTED');
    throw new PreviewError(fallback);
  }
}

async function readBytes(filePath: string, length: number): Promise<Buffer> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const result = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, result.bytesRead);
  } finally {
    await handle.close();
  }
}
