import {
  type FullDecoder,
  MediaDecodeError,
} from '../../modules/sources/media-validator.js';
import {
  BoundedProcessError,
  runBoundedProcess,
} from '../process/bounded-process.js';
import {
  getDefaultMediaResourceManager,
  type MediaResourceManager,
} from '../process/media-resources.js';

export class FfmpegDecoder implements FullDecoder {
  constructor(
    private readonly binary = process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg',
    private readonly timeoutMs = 30_000,
    private readonly resources: MediaResourceManager = getDefaultMediaResourceManager(),
  ) {}

  async decode(filePath: string, signal?: AbortSignal): Promise<void> {
    let result: Awaited<ReturnType<typeof runBoundedProcess>>;
    try {
      result = await runBoundedProcess(
        this.binary,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-xerror',
          '-nostdin',
          '-i',
          filePath,
          '-f',
          'null',
          '-',
        ],
        {
          timeoutMs: this.timeoutMs,
          signal,
          mediaResources: this.resources,
          resourcePath: filePath,
          maxStdoutBytes: 64 * 1024,
          maxStderrBytes: 128 * 1024,
        },
      );
    } catch (error) {
      if (error instanceof BoundedProcessError) {
        if (error.code === 'ABORTED') throw new MediaDecodeError('ABORTED');
        if (error.code === 'TIMEOUT') throw new MediaDecodeError('TIMEOUT');
      }
      throw error;
    }
    if (result.code !== 0) {
      throw new MediaDecodeError(
        'DECODE_FAILED',
        result.stderr.trim().slice(-500) || `ffmpeg exit ${result.code}`,
      );
    }
  }
}
