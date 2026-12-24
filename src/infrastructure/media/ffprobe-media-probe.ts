import { stat } from 'node:fs/promises';
import {
  MediaProbeError,
  type MediaProbe,
  type NormalizedMediaProbe,
  normalizeFfprobe,
} from '../../modules/sources/media-probe.js';
import {
  BoundedProcessError,
  runBoundedProcess,
} from '../process/bounded-process.js';

export interface FfprobeMediaProbeOptions {
  binary?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export class FfprobeMediaProbe implements MediaProbe {
  constructor(
    private readonly binary = process.env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe',
    private readonly timeoutMs = 30_000,
  ) {}

  async probe(
    filePath: string,
    signal?: AbortSignal,
  ): Promise<NormalizedMediaProbe> {
    const info = await stat(filePath).catch(() => null);
    if (!info?.isFile())
      throw new MediaProbeError('CORRUPT_MEDIA', 'not a file');
    let result: Awaited<ReturnType<typeof runBoundedProcess>>;
    try {
      result = await runBoundedProcess(
        this.binary,
        [
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          filePath,
        ],
        {
          timeoutMs: this.timeoutMs,
          signal,
          maxStdoutBytes: 2 * 1024 * 1024,
          maxStderrBytes: 64 * 1024,
        },
      );
    } catch (error) {
      if (error instanceof BoundedProcessError) {
        if (error.code === 'ABORTED') throw new MediaProbeError('ABORTED');
        if (error.code === 'TIMEOUT') throw new MediaProbeError('TIMEOUT');
        if (error.code === 'SPAWN_FAILED')
          throw new MediaProbeError('FFPROBE_UNAVAILABLE', error.message);
      }
      throw error;
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim().slice(-500) || `exit ${result.code}`;
      throw new MediaProbeError('CORRUPT_MEDIA', detail);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(result.stdout.toString('utf8'));
    } catch (error) {
      throw new MediaProbeError(
        'INVALID_OUTPUT',
        error instanceof Error ? error.message : 'invalid JSON',
      );
    }
    return normalizeFfprobe(payload);
  }
}
