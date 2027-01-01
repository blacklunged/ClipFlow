import {
  type CompositionLayout,
  resolveLayoutWindow,
} from '../../modules/clips/composition/layout.js';
import type { FramingMap } from '../../modules/clips/composition/framing.js';
import {
  type BackgroundRenderLayer,
  buildFocusedVideoFilter,
  type RenderProfile,
  rotationFilter,
} from '../../modules/clips/render/clip-renderer.js';
import type { MediaStreamSummary } from '../../modules/sources/media-probe.js';
import { buildFramingFilter } from './ffmpeg-framing.js';

export interface PreparedBackgroundSegments {
  filters: string[];
  labels: string[];
}

export interface CanvasSegmentOptions {
  contentLabel: string;
  stream: MediaStreamSummary;
  profile: RenderProfile;
  outputLabel: string;
  layout?: CompositionLayout;
  backgroundLabel?: string;
  framing?: FramingMap;
  framingStartMs?: number;
  framingSpeed?: number;
}

function validLabel(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9_]*$/.test(value);
}

function frameCount(durationMs: number): number {
  return Math.max(1, Math.ceil((durationMs * 30) / 1000));
}

function outputFramesFor(durationMs: number): number {
  if (!Number.isSafeInteger(durationMs) || durationMs < 1)
    throw new Error('INVALID_COMPOSITION: durationMs');
  return frameCount(durationMs);
}

function normalizedContentFilter(
  inputLabel: string,
  stream: MediaStreamSummary,
  outputLabel: string,
): string {
  if (!validLabel(inputLabel) || !validLabel(outputLabel))
    throw new Error('INVALID_COMPOSITION: label');
  if (stream.kind !== 'video' || stream.attachedPicture)
    throw new Error('INVALID_COMPOSITION: stream');
  return `[${inputLabel}]scale=iw*sar:ih:flags=lanczos,setsar=1,${rotationFilter(stream.rotationDegrees)}[${outputLabel}]`;
}

export function buildBackgroundSegments(
  inputIndex: number,
  stream: MediaStreamSummary,
  layer: BackgroundRenderLayer,
  profile: RenderProfile,
  durationMs: number,
  segmentFrames: readonly number[],
): PreparedBackgroundSegments {
  if (!Number.isSafeInteger(inputIndex) || inputIndex < 0)
    throw new Error('INVALID_COMPOSITION: backgroundInputIndex');
  if (stream.kind !== 'video' || stream.attachedPicture)
    throw new Error('INVALID_COMPOSITION: stream');
  if (
    segmentFrames.length === 0 ||
    segmentFrames.some((count) => !Number.isSafeInteger(count) || count < 1)
  )
    throw new Error('INVALID_COMPOSITION: segmentFrames');
  const totalFrames = segmentFrames.reduce((sum, count) => sum + count, 0);
  if (totalFrames !== outputFramesFor(durationMs))
    throw new Error('INVALID_COMPOSITION: frame duration');
  const temporal =
    layer.kind === 'video'
      ? `trim=start=${(layer.startMs ?? 0) / 1000}:duration=${durationMs / 1000},setpts=PTS-STARTPTS,fps=30`
      : 'setpts=PTS-STARTPTS,fps=30';
  const spatial =
    layer.fit === 'cover'
      ? buildFocusedVideoFilter(profile.width, profile.height, {
          focusX: layer.focusX,
          focusY: layer.focusY,
          zoom: 1,
        })
      : `scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,pad=${profile.width}:${profile.height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`;

  if (segmentFrames.length === 1) {
    return {
      filters: [
        `[${inputIndex}:${stream.index}]scale=iw*sar:ih:flags=lanczos,setsar=1,${rotationFilter(stream.rotationDegrees)},${temporal},${spatial},format=yuv420p,tpad=stop_mode=clone:stop=${totalFrames},trim=end_frame=${totalFrames},setpts=N/(30*TB)[background0]`,
      ],
      labels: ['background0'],
    };
  }

  const splitLabels = segmentFrames.map(
    (_, index) => `backgroundSource${index}`,
  );
  const outputLabels = segmentFrames.map((_, index) => `background${index}`);
  const filters = [
    `[${inputIndex}:${stream.index}]scale=iw*sar:ih:flags=lanczos,setsar=1,${rotationFilter(stream.rotationDegrees)},${temporal},${spatial},format=yuv420p,tpad=stop_mode=clone:stop=${totalFrames},trim=end_frame=${totalFrames},setpts=N/(30*TB),split=${segmentFrames.length}${splitLabels.map((label) => `[${label}]`).join('')}`,
  ];
  let offset = 0;
  for (const [index, count] of segmentFrames.entries()) {
    filters.push(
      `[${splitLabels[index]}]trim=start_frame=${offset}:end_frame=${offset + count},setpts=PTS-STARTPTS[${outputLabels[index]}]`,
    );
    offset += count;
  }
  return { filters, labels: outputLabels };
}

export function buildCanvasSegmentFilters(
  options: CanvasSegmentOptions,
): string[] {
  const {
    contentLabel,
    stream,
    profile,
    outputLabel,
    layout,
    backgroundLabel,
    framing,
    framingStartMs = 0,
    framingSpeed = 1,
  } = options;
  if (!validLabel(contentLabel) || !validLabel(outputLabel))
    throw new Error('INVALID_COMPOSITION: label');
  const filters: string[] = [];
  let sourceLabel = contentLabel;
  let sourceStream = stream;
  if (framing) {
    const normalized = `${outputLabel}SourceNormalized`;
    const framed = `${outputLabel}SourceFramed`;
    filters.push(normalizedContentFilter(contentLabel, stream, normalized));
    filters.push(
      buildFramingFilter(
        normalized,
        framed,
        framing,
        framingStartMs,
        framingSpeed,
      ),
    );
    sourceLabel = framed;
    sourceStream = {
      ...stream,
      rotationDegrees: null,
      sampleAspectRatio: '1:1',
    };
  }

  if (!layout) {
    filters.push(
      `[${sourceLabel}]scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,pad=${profile.width}:${profile.height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p[${outputLabel}]`,
    );
    return filters;
  }
  if (layout.kind === 'cover') {
    filters.push(
      `[${sourceLabel}]${buildFocusedVideoFilter(profile.width, profile.height, layout)},format=yuv420p[${outputLabel}]`,
    );
    return filters;
  }

  const window = resolveLayoutWindow(layout, profile.width, profile.height);
  const normalizedLabel = `${outputLabel}Normalized`;
  filters.push(
    normalizedContentFilter(sourceLabel, sourceStream, normalizedLabel),
  );
  let foregroundSource = normalizedLabel;
  let background = backgroundLabel;
  const backgroundOutput = `${outputLabel}Background`;

  if (layout.background.kind === 'blur') {
    foregroundSource = `${outputLabel}ForegroundSource`;
    filters.push(
      `[${normalizedLabel}]split=2[${foregroundSource}][${backgroundOutput}Source]`,
      `[${backgroundOutput}Source]${buildFocusedVideoFilter(Math.min(profile.width, 360), Math.min(profile.height, 640), { focusX: 0.5, focusY: 0.5, zoom: 1 })},boxblur=12:2:6:2,scale=${profile.width}:${profile.height}:flags=lanczos,setsar=1,format=yuv420p[${backgroundOutput}]`,
    );
    background = backgroundOutput;
  } else if (layout.background.kind === 'solid') {
    foregroundSource = `${outputLabel}ForegroundSource`;
    filters.push(
      `[${normalizedLabel}]format=yuv420p[${foregroundSource}]`,
      `color=c=0x${layout.background.color.slice(1)}:s=${profile.width}x${profile.height}:r=30,format=yuv420p[${backgroundOutput}]`,
    );
    background = backgroundOutput;
  } else {
    if (!backgroundLabel)
      throw new Error('INVALID_COMPOSITION: background label missing');
    background = backgroundLabel;
  }

  const foreground = `${outputLabel}Foreground`;
  const foregroundFilter =
    layout.kind === 'contain'
      ? `scale=${window.width}:${window.height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,setsar=1`
      : buildFocusedVideoFilter(window.width, window.height, layout);
  filters.push(`[${foregroundSource}]${foregroundFilter}[${foreground}]`);

  let overlayForeground = foreground;
  if (layout.kind === 'circle') {
    const masked = `${outputLabel}Circle`;
    const center = (window.width - 1) / 2;
    const edge = window.width / 2 + 0.5;
    const mask = `${outputLabel}Mask`;
    filters.push(
      `[${foreground}]format=yuv444p[${mask}Input]`,
      `color=c=black:s=${window.width}x${window.height}:r=30,format=gray,trim=end_frame=1,geq=lum='255*clip(${edge}-hypot(X-${center},Y-${center}),0,1)'[${mask}]`,
      `[${mask}Input][${mask}]alphamerge[${masked}]`,
    );
    overlayForeground = masked;
  }

  // Both layers already run at 30 fps. A second fps filter can drop the last
  // frame at overlay EOF and shorten each independently composed insert span.
  filters.push(
    `[${background}][${overlayForeground}]overlay=x='${window.x}+(${window.width}-overlay_w)/2':y='${window.y}+(${window.height}-overlay_h)/2':eval=init:shortest=1:format=yuv444,format=yuv420p,setsar=1[${outputLabel}]`,
  );
  return filters;
}
