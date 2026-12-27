import { access, copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  buildAudioFilter,
  buildVideoFilter,
  type InsertRenderTiming,
  RENDER_PROFILES,
  type RenderRequest,
  validateRenderRequest,
} from '../../modules/clips/render/clip-renderer.js';
import type { MediaProbe } from '../../modules/sources/media-probe.js';
import {
  getDefaultMediaResourceManager,
  type MediaResourceManager,
} from '../process/media-resources.js';
import {
  cleanupOrphanedTemporaryDirectories,
  markTemporaryPathActive,
} from '../process/temporary-artifacts.js';
import {
  buildBannerOverlay,
  validateBannerLayer,
} from './ffmpeg-banner-overlay.js';
import {
  type FfmpegExecutionOptions,
  FfmpegExecutor,
} from './ffmpeg-executor.js';
import { buildInsertJoinPlan } from './ffmpeg-insert-join.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';

export interface FfmpegRunner {
  run(
    args: readonly string[],
    options?: FfmpegExecutionOptions,
  ): Promise<unknown>;
}

export class FfmpegClipRenderer {
  constructor(
    private readonly executor: FfmpegRunner = new FfmpegExecutor(),
    private readonly probe: MediaProbe = new FfprobeMediaProbe(),
    private readonly resources: MediaResourceManager = getDefaultMediaResourceManager(),
  ) {}

  async render(
    request: RenderRequest,
  ): Promise<InsertRenderTiming | undefined> {
    validateRenderRequest(request);
    if (request.banner) {
      validateBannerLayer(request.banner);
      if (request.banner.interval.endMs > request.endMs - request.startMs)
        throw new Error('INVALID_BANNER: interval');
    }
    await access(request.inputPath);
    if (request.subtitlePath) await access(request.subtitlePath);
    if (request.banner) await access(request.banner.inputPath);
    if (request.insertion) await access(request.insertion.inputPath);
    return this.resources.run(
      async () => {
        const profile =
          RENDER_PROFILES[request.profile ?? 'vertical-360-preview'];
        const inputProbe = await this.probe.probe(
          request.inputPath,
          request.signal,
        );
        const video = inputProbe.streams.find(
          (stream) => stream.kind === 'video' && !stream.attachedPicture,
        );
        if (!video) throw new Error('VIDEO_STREAM_MISSING');
        let insertionProbe = inputProbe;
        let insertPlan: ReturnType<typeof buildInsertJoinPlan> | undefined;
        if (request.insertion) {
          if (request.insertion.chromaKey)
            throw new Error('INSERT_CHROMAKEY_UNSUPPORTED');
          if (
            resolve(request.insertion.inputPath) !== resolve(request.inputPath)
          )
            insertionProbe = await this.probe.probe(
              request.insertion.inputPath,
              request.signal,
            );
          insertPlan = buildInsertJoinPlan(
            request,
            inputProbe,
            insertionProbe,
            profile,
            request.subtitlePath ? 'captions.ass' : undefined,
          );
        }
        if (request.banner?.video) {
          const bannerProbe = await this.probe.probe(
            request.banner.inputPath,
            request.signal,
          );
          const bannerVideo = bannerProbe.streams.find(
            (stream) =>
              stream.kind === 'video' &&
              stream.index === request.banner?.streamIndex &&
              !stream.attachedPicture,
          );
          if (!bannerVideo) throw new Error('BANNER_VIDEO_STREAM_MISSING');
          const requiredDurationMs =
            request.banner.video.startMs +
            request.banner.interval.endMs -
            request.banner.interval.startMs;
          if (
            bannerVideo.durationMs === null ||
            bannerVideo.durationMs < requiredDurationMs
          )
            throw new Error('BANNER_VIDEO_TOO_SHORT');
        }
        const outputParent = dirname(request.outputPath);
        await mkdir(outputParent, { recursive: true });
        await cleanupOrphanedTemporaryDirectories({
          rootDirectory: outputParent,
          kind: 'render-output',
        });
        const outputDirectory = await mkdtemp(
          join(outputParent, '.clipflow-render-'),
        );
        const releaseActive = markTemporaryPathActive(outputDirectory);
        const temporaryOutput = join(outputDirectory, 'result.mp4');
        try {
          let subtitleFilename: string | null = null;
          if (request.subtitlePath) {
            subtitleFilename = 'captions.ass';
            await copyFile(
              request.subtitlePath,
              join(outputDirectory, subtitleFilename),
            );
          }
          const hasAudio = inputProbe.streams.some(
            (stream) => stream.kind === 'audio',
          );
          const timeoutMs =
            request.timeoutMs ??
            (profile.name === 'vertical-1080-v1' ? 600000 : 120000);
          const baseVideoFilter = buildVideoFilter(
            profile,
            request.startMs,
            request.endMs,
            video,
          );
          const videoFilter = request.banner
            ? buildBannerOverlay(
                baseVideoFilter,
                request.banner,
                profile,
                subtitleFilename ?? undefined,
              )
            : `[0:v:0]${baseVideoFilter}${subtitleFilename ? `,ass=${subtitleFilename}` : ''}[v]`;
          const outputVideoFilter = insertPlan?.filterComplex ?? videoFilter;
          const bannerInputArgs = request.banner
            ? [
                ...(request.banner.video ? [] : ['-framerate', '30']),
                '-i',
                request.banner.inputPath,
              ]
            : [];
          await this.executor.run(
            [
              '-hide_banner',
              '-nostdin',
              '-y',
              '-noautorotate',
              ...(request.insertion ? ['-threads', '2'] : []),
              '-i',
              resolve(request.inputPath),
              ...bannerInputArgs,
              ...(request.insertion && insertPlan && !insertPlan.internal
                ? [
                    '-noautorotate',
                    '-threads',
                    '2',
                    '-i',
                    resolve(request.insertion.inputPath),
                  ]
                : []),
              ...(request.insertion
                ? ['-filter_threads', '2', '-filter_complex_threads', '2']
                : []),
              '-filter_complex',
              request.insertion
                ? outputVideoFilter
                : `${videoFilter};${hasAudio ? `[0:a:0]${buildAudioFilter(request.startMs, request.endMs)}[a]` : `${buildAudioFilter(request.startMs, request.endMs, false)}[a]`}`,
              '-map',
              '[v]',
              '-map',
              '[a]',
              '-c:v',
              'libx264',
              '-preset',
              'medium',
              ...(request.insertion ? ['-threads', '2'] : []),
              '-b:v',
              profile.videoBitrate,
              '-pix_fmt',
              'yuv420p',
              '-r',
              '30',
              ...(insertPlan
                ? ['-frames:v', String(insertPlan.outputFrames)]
                : []),
              '-c:a',
              'aac',
              '-ar',
              '48000',
              '-ac',
              '2',
              '-movflags',
              '+faststart',
              temporaryOutput,
            ],
            {
              signal: request.signal,
              timeoutMs,
              resourcePath: outputParent,
              ...(subtitleFilename ? { cwd: outputDirectory } : {}),
              onProgress: undefined,
            },
          );
          await rename(temporaryOutput, request.outputPath);
          if (insertPlan)
            return {
              framesPerSecond: 30,
              entryFrame: insertPlan.entryFrame,
              exitFrame: insertPlan.exitFrame,
              outputFrames: insertPlan.outputFrames,
            };
          return undefined;
        } finally {
          releaseActive();
          await rm(outputDirectory, { recursive: true, force: true });
        }
      },
      { path: dirname(request.outputPath), signal: request.signal },
    );
  }
}
