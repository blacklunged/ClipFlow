import { mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AudioInterval, AudioMixSpec } from '../../catalog/audio-mix.js';

export interface WorkRenderAudioInput {
  inputPath: string;
  outputPath: string;
  musicPath?: string;
  musicPause?: AudioInterval;
  spec: AudioMixSpec;
  durationMs: number;
  signal?: AbortSignal;
}

interface AudioMixer {
  execute(input: {
    source: { inputPath: string; startMs: number; endMs: number };
    outputPath: string;
    spec: AudioMixSpec;
    musicPath?: string;
    musicPause?: AudioInterval;
    signal?: AbortSignal;
  }): Promise<{ passed: boolean }>;
}

interface VideoMuxer {
  run(
    args: readonly string[],
    options: { timeoutMs: number; resourcePath: string; signal?: AbortSignal },
  ): Promise<unknown>;
}

export class WorkRenderAudioError extends Error {
  constructor(
    readonly code: 'INVALID_DURATION' | 'MIX_FAILED',
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}

/** Applies the supported mix to rendered audio, then copies the H.264 video stream. */
export class WorkRenderAudioMixer {
  constructor(
    private readonly audioMix: AudioMixer,
    private readonly ffmpeg: VideoMuxer,
  ) {}

  async apply(input: WorkRenderAudioInput): Promise<void> {
    if (!Number.isSafeInteger(input.durationMs) || input.durationMs <= 0)
      throw new WorkRenderAudioError('INVALID_DURATION');
    const directory = await mkdtemp(
      join(dirname(input.outputPath), '.clipflow-render-audio-'),
    );
    const audioPath = join(directory, 'mixed-audio.wav');
    const muxedPath = join(directory, 'render-with-mix.mp4');
    try {
      const report = await this.audioMix.execute({
        source: {
          inputPath: input.inputPath,
          startMs: 0,
          endMs: input.durationMs,
        },
        outputPath: audioPath,
        spec: input.spec,
        ...(input.musicPath ? { musicPath: input.musicPath } : {}),
        ...(input.musicPause ? { musicPause: input.musicPause } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (!report.passed) throw new WorkRenderAudioError('MIX_FAILED');
      await this.ffmpeg.run(
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-threads',
          '1',
          '-i',
          input.inputPath,
          '-i',
          audioPath,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-map_metadata',
          '0',
          '-map_chapters',
          '-1',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-shortest',
          '-movflags',
          '+faststart',
          '-f',
          'mp4',
          '-y',
          muxedPath,
        ],
        {
          timeoutMs: 120_000,
          resourcePath: directory,
          ...(input.signal ? { signal: input.signal } : {}),
        },
      );
      await rename(muxedPath, input.outputPath);
    } catch (error) {
      throw new WorkRenderAudioError('MIX_FAILED', { cause: error });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
