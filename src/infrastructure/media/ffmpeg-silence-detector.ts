import {
  type FfmpegExecutionOptions,
  FfmpegExecutor,
} from './ffmpeg-executor.js';

interface FfmpegRunner {
  run(
    args: readonly string[],
    options?: FfmpegExecutionOptions,
  ): Promise<unknown>;
}

export interface SilenceDetectorOptions {
  thresholdDb?: number;
  minimumSilenceSeconds?: number;
  timeoutMs?: number;
}

/** Detects a track that remains below the configured level for its whole duration. */
export class FfmpegSilenceDetector {
  constructor(
    private readonly executor: FfmpegRunner = new FfmpegExecutor(),
    private readonly options: SilenceDetectorOptions = {},
  ) {}

  async detect(filePath: string, signal?: AbortSignal): Promise<boolean> {
    const thresholdDb = this.options.thresholdDb ?? -50;
    const minimumSilenceSeconds = this.options.minimumSilenceSeconds ?? 0.2;
    let diagnostics = '';
    let processedDurationMs: number | null = null;
    const execution: FfmpegExecutionOptions = {
      timeoutMs: this.options.timeoutMs,
      signal,
      onStderr: (chunk) => {
        diagnostics += chunk.toString('utf8');
      },
      onProgress: (progress) => {
        if (progress.outTimeMs !== null)
          processedDurationMs = progress.outTimeMs;
      },
    };
    await this.executor.run(
      [
        '-hide_banner',
        '-nostdin',
        '-i',
        filePath,
        '-vn',
        '-af',
        `silencedetect=n=${thresholdDb}dB:d=${minimumSilenceSeconds}`,
        '-f',
        'null',
        '-',
      ],
      execution,
    );
    const output = diagnostics;
    const starts = [
      ...output.matchAll(/silence_start:\s*(-?\d+(?:\.\d+)?)/g),
    ].map((match) => Number(match[1]));
    const durations = [
      ...output.matchAll(/silence_duration:\s*(-?\d+(?:\.\d+)?)/g),
    ].map((match) => Number(match[1]));
    const longestSilence = Math.max(0, ...durations);
    const durationToleranceSeconds = 0.15;
    const expectedDuration =
      processedDurationMs === null
        ? longestSilence
        : processedDurationMs / 1000;
    return (
      starts.some((start) => start <= 0.1) &&
      longestSilence >= expectedDuration - durationToleranceSeconds
    );
  }
}
