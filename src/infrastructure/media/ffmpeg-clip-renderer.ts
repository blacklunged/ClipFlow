import { access, copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveLayoutWindow } from '../../modules/clips/composition/layout.js';
import {
  buildAudioFilter,
  buildFocusedVideoFilter,
  buildVideoFilter,
  buildVideoPrefixFilter,
  RENDER_PROFILES,
  type RenderProfile,
  type RenderRequest,
  type RenderVideoMetadata,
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
  type FfmpegExecutionOptions,
  FfmpegExecutor,
} from './ffmpeg-executor.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';

export interface FfmpegRunner {
  run(
    args: readonly string[],
    options?: FfmpegExecutionOptions,
  ): Promise<unknown>;
}

function buildVideoGraph(
  request: RenderRequest,
  profile: RenderProfile,
  video: RenderVideoMetadata,
): string {
  const { startMs, endMs, layout } = request;
  if (!layout || layout.kind === 'cover')
    return `[0:v:0]${buildVideoFilter(profile, startMs, endMs, video, layout)}`;
  const { x, y, width, height } = resolveLayoutWindow(
    layout,
    profile.width,
    profile.height,
  );
  const prefix = `[0:v:0]${buildVideoPrefixFilter(startMs, endMs, video)},fps=30`;
  const background = layout.background;
  const graph =
    background.kind === 'blur'
      ? [
          `${prefix},split[main][blurInput]`,
          `[blurInput]${buildFocusedVideoFilter(360, 640, { focusX: 0.5, focusY: 0.5, zoom: 1 })},boxblur=12:2:6:2,scale=${profile.width}:${profile.height},setsar=1[background]`,
        ]
      : [
          `${prefix}[main]`,
          `color=c=0x${background.color.slice(1)}:s=${profile.width}x${profile.height}:r=30[background]`,
        ];
  const foreground =
    layout.kind === 'contain'
      ? `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1`
      : buildFocusedVideoFilter(width, height, layout);
  if (layout.kind === 'circle') {
    const center = (width - 1) / 2;
    const edge = width / 2 + 0.5;
    // The alpha plane is constant and alphamerge repeats its last frame.
    graph.push(
      `[main]${foreground},format=yuv444p[circleInput]`,
      `color=c=black:s=${width}x${height}:r=30,format=gray,trim=end_frame=1,geq=lum='255*clip(${edge}-hypot(X-${center},Y-${center}),0,1)'[mask]`,
      '[circleInput][mask]alphamerge[foreground]',
    );
  } else {
    graph.push(`[main]${foreground}[foreground]`);
  }
  graph.push(
    `[background][foreground]overlay=x='${x}+(${width}-overlay_w)/2':y='${y}+(${height}-overlay_h)/2':eval=init:shortest=1:format=yuv444,format=yuv420p`,
  );
  return graph.join(';');
}

export class FfmpegClipRenderer {
  constructor(
    private readonly executor: FfmpegRunner = new FfmpegExecutor(),
    private readonly probe: MediaProbe = new FfprobeMediaProbe(),
    private readonly resources: MediaResourceManager = getDefaultMediaResourceManager(),
  ) {}

  async render(request: RenderRequest): Promise<void> {
    validateRenderRequest(request);
    await access(request.inputPath);
    if (request.subtitlePath) await access(request.subtitlePath);
    await this.resources.run(
      async () => {
        const profile =
          RENDER_PROFILES[request.profile ?? 'vertical-360-preview'];
        const inputProbe = await this.probe.probe(
          request.inputPath,
          request.signal,
        );
        const video = inputProbe.streams.find(
          (stream) => stream.kind === 'video',
        );
        if (!video) throw new Error('VIDEO_STREAM_MISSING');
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
        try {
          await this.executor.run(
            [
              '-hide_banner',
              '-nostdin',
              '-y',
              '-noautorotate',
              '-i',
              request.inputPath,
              ...(request.layout ? ['-filter_complex_threads', '2'] : []),
              '-filter_complex',
              `${buildVideoGraph(request, profile, video)}${subtitleFilename ? `,ass=${subtitleFilename}` : ''}[v];${hasAudio ? `[0:a:0]${buildAudioFilter(request.startMs, request.endMs)}[a]` : `${buildAudioFilter(request.startMs, request.endMs, false)}[a]`}`,
              '-map',
              '[v]',
              '-map',
              '[a]',
              '-c:v',
              'libx264',
              '-preset',
              'medium',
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
        } finally {
          releaseActive();
          await rm(outputDirectory, { recursive: true, force: true });
        }
      },
      { path: dirname(request.outputPath), signal: request.signal },
    );
  }
}
