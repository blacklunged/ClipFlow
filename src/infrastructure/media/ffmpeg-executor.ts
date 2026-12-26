import {
  BoundedProcessError,
  type BoundedProcessResult,
  runBoundedProcess,
} from '../process/bounded-process.js';
import {
  getDefaultMediaResourceManager,
  type MediaResourceManager,
} from '../process/media-resources.js';

export interface FfmpegProgress {
  readonly values: ReadonlyMap<string, string>;
  readonly outTimeMs: number | null;
  readonly progress: string | null;
}

export interface FfmpegExecutionOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxStderrBytes?: number;
  killGraceMs?: number;
  resourcePath?: string;
  minFreeDiskBytes?: number;
  onProgress?: (progress: FfmpegProgress) => void;
  onStderr?: (chunk: Buffer) => void;
}

export class FfmpegExecutionError extends Error {
  constructor(
    readonly code:
      | 'TIMEOUT'
      | 'ABORTED'
      | 'OUTPUT_LIMIT'
      | 'SPAWN_FAILED'
      | 'DISK_SPACE_INSUFFICIENT'
      | 'FAILED',
    message: string = code,
    readonly result?: BoundedProcessResult,
  ) {
    super(message);
  }
}

function parseProgress(lines: string[]): FfmpegProgress {
  const values = new Map<string, string>();
  for (const line of lines) {
    const separator = line.indexOf('=');
    if (separator > 0)
      values.set(line.slice(0, separator), line.slice(separator + 1));
  }
  const outTime = values.get('out_time_ms');
  const outTimeMs =
    outTime && /^-?\d+$/.test(outTime) ? Number(outTime) / 1000 : null;
  return {
    values,
    outTimeMs: Number.isFinite(outTimeMs) ? outTimeMs : null,
    progress: values.get('progress') ?? null,
  };
}

export class FfmpegExecutor {
  constructor(
    private readonly binary = process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg',
    private readonly resources: MediaResourceManager = getDefaultMediaResourceManager(),
  ) {}

  async run(
    args: readonly string[],
    options: FfmpegExecutionOptions = {},
  ): Promise<BoundedProcessResult> {
    let pending = '';
    const onStdout = (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      if (lines.length > 0) options.onProgress?.(parseProgress(lines));
    };
    try {
      const result = await runBoundedProcess(this.binary, args, {
        ...options,
        mediaResources: this.resources,
        resourcePath: options.resourcePath ?? options.cwd ?? process.cwd(),
        maxStdoutBytes: 256 * 1024,
        onStdout,
        onStderr: options.onStderr,
      });
      if (result.code !== 0)
        throw new FfmpegExecutionError(
          'FAILED',
          result.stderr.trim().slice(-500),
          result,
        );
      return result;
    } catch (error) {
      if (error instanceof FfmpegExecutionError) throw error;
      if (error instanceof BoundedProcessError)
        throw new FfmpegExecutionError(error.code, error.message);
      throw error;
    }
  }
}
