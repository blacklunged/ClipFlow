import { access, copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  FramingMapError,
  parseFramingMap,
} from '../../modules/clips/composition/framing.js';
import {
  type BackgroundRenderLayer,
  buildAudioFilter,
  buildVideoFilter,
  buildVideoPlaybackFpsFilter,
  buildVideoPrefixFilter,
  type InsertRenderTiming,
  RENDER_PROFILES,
  type RenderProfile,
  type RenderRequest,
  scenePlaybackDurationMs,
  validateRenderRequest,
} from '../../modules/clips/render/clip-renderer.js';
import {
  displayVideoGeometry,
  type MediaProbe,
  type MediaStreamSummary,
  type NormalizedMediaProbe,
} from '../../modules/sources/media-probe.js';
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
  buildBannerOverlayFromLabel,
  validateBannerLayer,
} from './ffmpeg-banner-overlay.js';
import {
  buildBackgroundSegments,
  buildCanvasSegmentFilters,
} from './ffmpeg-composition.js';
import {
  FfmpegExecutionError,
  type FfmpegExecutionOptions,
  FfmpegExecutor,
} from './ffmpeg-executor.js';
import { buildInsertJoinPlan } from './ffmpeg-insert-join.js';
import { buildVideoVariationFilter } from './ffmpeg-video-variation.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';

export interface FfmpegRunner {
  run(
    args: readonly string[],
    options?: FfmpegExecutionOptions,
  ): Promise<unknown>;
}

function backgroundInputIndex(request: RenderRequest): number | undefined {
  if (!request.background) return undefined;
  return (
    1 + Number(Boolean(request.banner)) + Number(Boolean(request.insertion))
  );
}

function backgroundInputArgs(background: BackgroundRenderLayer): string[] {
  return [
    ...(background.kind === 'video' && background.loop
      ? ['-stream_loop', '-1']
      : []),
    ...(background.kind === 'image' ? ['-loop', '1', '-framerate', '30'] : []),
    '-noautorotate',
    '-i',
    resolve(background.inputPath),
  ];
}

function selectedStream(
  probe: NormalizedMediaProbe,
  streamIndex: number | undefined,
  missingCode: string,
): MediaStreamSummary {
  const stream = probe.streams.find(
    (candidate) =>
      candidate.kind === 'video' &&
      (streamIndex === undefined || candidate.index === streamIndex) &&
      !candidate.attachedPicture,
  );
  if (!stream) throw new Error(missingCode);
  return stream;
}

function validateBackgroundDuration(
  background: BackgroundRenderLayer,
  stream: MediaStreamSummary,
  durationMs: number,
): void {
  if (background.kind !== 'video' || background.loop) return;
  const available = stream.durationMs;
  if (available === null || (background.startMs ?? 0) + durationMs > available)
    throw new Error('BACKGROUND_VIDEO_TOO_SHORT');
}

function noInsertionVideoComplex(
  request: RenderRequest,
  profile: RenderProfile,
  video: MediaStreamSummary,
  backgroundStream: MediaStreamSummary | undefined,
  subtitleFilename: string | undefined,
): string {
  const variation = buildVideoVariationFilter(request.videoVariation);
  if (!request.layout && !request.framing) {
    const baseVideoFilter = buildVideoFilter(
      profile,
      request.startMs,
      request.endMs,
      video,
      undefined,
      request.playback,
      variation,
    );
    if (request.banner)
      return buildBannerOverlay(
        baseVideoFilter,
        request.banner,
        profile,
        subtitleFilename,
      );
    return `[0:${video.index}]${baseVideoFilter}${subtitleFilename ? `,ass=${subtitleFilename}` : ''}[v]`;
  }

  const durationMs = scenePlaybackDurationMs(
    request.startMs,
    request.endMs,
    request.playback,
  );
  const outputFrames = Math.max(1, Math.ceil((durationMs * 30) / 1000));
  const filters: string[] = [];
  let backgroundLabel: string | undefined;
  if (
    request.layout &&
    request.layout.kind !== 'cover' &&
    (request.layout.background.kind === 'image' ||
      request.layout.background.kind === 'video')
  ) {
    const inputIndex = backgroundInputIndex(request);
    if (!request.background || !backgroundStream || inputIndex === undefined)
      throw new Error('BACKGROUND_STREAM_MISSING');
    const prepared = buildBackgroundSegments(
      inputIndex,
      backgroundStream,
      request.background,
      profile,
      durationMs,
      [outputFrames],
    );
    filters.push(...prepared.filters);
    backgroundLabel = prepared.labels[0];
  }

  filters.push(
    `[0:${video.index}]${buildVideoPrefixFilter(request.startMs, request.endMs, video, request.playback)}${variation ? `,${variation}` : ''},${buildVideoPlaybackFpsFilter(request.startMs, request.endMs, request.playback)}[mainNormalized]`,
    ...buildCanvasSegmentFilters({
      contentLabel: 'mainNormalized',
      stream: { ...video, rotationDegrees: null, sampleAspectRatio: '1:1' },
      profile,
      outputLabel: 'base',
      layout: request.layout,
      backgroundLabel,
      ...(request.framing ? { framing: request.framing } : {}),
      framingStartMs: request.startMs,
      framingSpeed: request.playback?.speed,
    }),
  );
  if (request.banner) {
    filters.push(
      buildBannerOverlayFromLabel(
        'base',
        request.banner,
        profile,
        subtitleFilename,
        1,
      ),
    );
  } else {
    filters.push(
      `[base]${subtitleFilename ? `ass=${subtitleFilename},` : ''}format=yuv420p[v]`,
    );
  }
  return filters.join(';');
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
    const durationMs = scenePlaybackDurationMs(
      request.startMs,
      request.endMs,
      request.playback,
    );
    if (request.banner) {
      validateBannerLayer(request.banner);
      if (
        request.banner.interval.endMs >
        (request.insertion?.map.outputDurationMs ?? durationMs)
      )
        throw new Error('INVALID_BANNER: interval');
    }
    await access(request.inputPath);
    if (request.subtitlePath) await access(request.subtitlePath);
    if (request.banner) await access(request.banner.inputPath);
    if (request.insertion) await access(request.insertion.inputPath);
    if (request.background) await access(request.background.inputPath);
    return this.resources.run(
      async () => {
        const profile =
          RENDER_PROFILES[request.profile ?? 'vertical-360-preview'];
        const inputProbe = await this.probe.probe(
          request.inputPath,
          request.signal,
        );
        const video = selectedStream(
          inputProbe,
          undefined,
          'VIDEO_STREAM_MISSING',
        );
        if (request.framing) {
          const geometry = displayVideoGeometry(video);
          if (!geometry) throw new Error('INVALID_FRAMING: source');
          try {
            parseFramingMap(request.framing, {
              ...(inputProbe.durationMs === null
                ? {}
                : { durationMs: inputProbe.durationMs }),
              sourceWidth: geometry.width,
              sourceHeight: geometry.height,
            });
          } catch (error) {
            if (error instanceof FramingMapError)
              throw new Error(`INVALID_FRAMING: ${error.field}`);
            throw error;
          }
        }
        let backgroundStream: MediaStreamSummary | undefined;
        if (request.background) {
          const backgroundProbe = await this.probe.probe(
            request.background.inputPath,
            request.signal,
          );
          backgroundStream = selectedStream(
            backgroundProbe,
            request.background.streamIndex,
            'BACKGROUND_VIDEO_STREAM_MISSING',
          );
          validateBackgroundDuration(
            request.background,
            backgroundStream,
            request.insertion?.map.outputDurationMs ?? durationMs,
          );
        }
        let insertionProbe = inputProbe;
        let insertPlan: ReturnType<typeof buildInsertJoinPlan> | undefined;
        if (request.insertion) {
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
            request.layout || request.framing
              ? {
                  ...(request.layout ? { layout: request.layout } : {}),
                  ...(request.framing ? { framing: request.framing } : {}),
                  ...(request.background
                    ? { background: request.background }
                    : {}),
                  ...(backgroundInputIndex(request) !== undefined
                    ? { backgroundInputIndex: backgroundInputIndex(request) }
                    : {}),
                  ...(backgroundStream ? { backgroundStream } : {}),
                }
              : undefined,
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
          const { startMs, loop } = request.banner.video;
          const { startMs: showFrom, endMs: showUntil } =
            request.banner.interval;
          const requiredDurationMs =
            startMs + (loop ? 1 : showUntil - showFrom);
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
          const outputVideoFilter = insertPlan
            ? insertPlan.filterComplex
            : noInsertionVideoComplex(
                request,
                profile,
                video,
                backgroundStream,
                subtitleFilename ?? undefined,
              );
          const bannerInputArgs = request.banner
            ? [
                ...(request.banner.video ? [] : ['-framerate', '30']),
                ...(request.banner.video?.loop ? ['-stream_loop', '-1'] : []),
                '-i',
                request.banner.inputPath,
              ]
            : [];
          const backgroundArgs = request.background
            ? backgroundInputArgs(request.background)
            : [];
          const filterComplex = request.insertion
            ? outputVideoFilter
            : `${outputVideoFilter};${hasAudio ? '[0:a:0]' : ''}${buildAudioFilter(request.startMs, request.endMs, hasAudio, request.playback)}[a]`;
          await this.executor.run(
            [
              '-hide_banner',
              '-nostdin',
              '-y',
              '-noautorotate',
              ...(request.insertion ? ['-threads', '2'] : []),
              '-i',
              resolve(request.inputPath),
              ...(request.insertion
                ? [
                    '-noautorotate',
                    '-threads',
                    '2',
                    '-i',
                    resolve(request.insertion.inputPath),
                  ]
                : []),
              ...bannerInputArgs,
              ...backgroundArgs,
              ...(request.insertion
                ? ['-filter_threads', '2', '-filter_complex_threads', '2']
                : []),
              '-filter_complex',
              filterComplex,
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
        } catch (error) {
          if (
            request.playback &&
            error instanceof FfmpegExecutionError &&
            /No such filter: ['"]?(?:rubberband|atempo|highpass|lowpass|aecho)\b/i.test(
              error.result?.stderr ?? error.message,
            )
          )
            throw new Error('PLAYBACK_FILTER_UNAVAILABLE', { cause: error });
          throw error;
        } finally {
          releaseActive();
          await rm(outputDirectory, { recursive: true, force: true });
        }
      },
      { path: dirname(request.outputPath), signal: request.signal },
    );
  }
}
