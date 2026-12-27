import { BANNER_CANVAS } from '../../modules/clips/composition/banner-settings.js';
import type {
  BannerRenderLayer,
  RenderProfile,
} from '../../modules/clips/render/clip-renderer.js';

function finiteInteger(value: number, minimum: number): boolean {
  return Number.isSafeInteger(value) && value >= minimum;
}

export function validateBannerLayer(banner: BannerRenderLayer): void {
  if (!banner.inputPath.trim() || banner.inputPath.includes('\0'))
    throw new Error('INVALID_BANNER: inputPath');
  if (!finiteInteger(banner.streamIndex, 0))
    throw new Error('INVALID_BANNER: streamIndex');
  if (
    !finiteInteger(banner.interval.startMs, 0) ||
    !finiteInteger(banner.interval.endMs, 1) ||
    banner.interval.endMs <= banner.interval.startMs
  )
    throw new Error('INVALID_BANNER: interval');
  const { x, y, width, height } = banner.rect;
  if (
    !finiteInteger(x, 0) ||
    !finiteInteger(y, 0) ||
    !finiteInteger(width, 1) ||
    !finiteInteger(height, 1) ||
    x + width > BANNER_CANVAS.width ||
    y + height > BANNER_CANVAS.height
  )
    throw new Error('INVALID_BANNER: rect');
  if (banner.video !== undefined) {
    if (!finiteInteger(banner.video.startMs, 0))
      throw new Error('INVALID_BANNER: video.startMs');
    if (!/^[0-9a-f]{6}$/i.test(banner.video.key.color))
      throw new Error('INVALID_BANNER: video.key.color');
    if (
      !Number.isFinite(banner.video.key.similarity) ||
      banner.video.key.similarity < 0.01 ||
      banner.video.key.similarity > 1
    )
      throw new Error('INVALID_BANNER: video.key.similarity');
    if (
      !Number.isFinite(banner.video.key.blend) ||
      banner.video.key.blend < 0 ||
      banner.video.key.blend > 1
    )
      throw new Error('INVALID_BANNER: video.key.blend');
  }
}

function profileRect(
  banner: BannerRenderLayer,
  profile: RenderProfile,
): { x: number; y: number; width: number; height: number } {
  const left = Math.min(
    profile.width - 1,
    Math.round((banner.rect.x * profile.width) / BANNER_CANVAS.width),
  );
  const top = Math.min(
    profile.height - 1,
    Math.round((banner.rect.y * profile.height) / BANNER_CANVAS.height),
  );
  const right = Math.round(
    ((banner.rect.x + banner.rect.width) * profile.width) / BANNER_CANVAS.width,
  );
  const bottom = Math.round(
    ((banner.rect.y + banner.rect.height) * profile.height) /
      BANNER_CANVAS.height,
  );
  return {
    x: left,
    y: top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}

export function buildBannerOverlay(
  baseFilter: string,
  banner: BannerRenderLayer,
  profile: RenderProfile,
  subtitleFilename?: string,
): string {
  return buildBannerOverlayParts(
    `[0:v:0]${baseFilter},format=yuv444p[base]`,
    banner,
    profile,
    subtitleFilename,
    1,
  );
}

export function buildBannerOverlayFromLabel(
  baseLabel: string,
  banner: BannerRenderLayer,
  profile: RenderProfile,
  subtitleFilename?: string,
  inputIndex = 1,
): string {
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(baseLabel))
    throw new Error('INVALID_BANNER: baseLabel');
  return buildBannerOverlayParts(
    `[${baseLabel}]format=yuv444p[base]`,
    banner,
    profile,
    subtitleFilename,
    inputIndex,
  );
}

function buildBannerOverlayParts(
  baseSource: string,
  banner: BannerRenderLayer,
  profile: RenderProfile,
  subtitleFilename: string | undefined,
  inputIndex: number,
): string {
  validateBannerLayer(banner);
  if (!Number.isSafeInteger(inputIndex) || inputIndex < 0)
    throw new Error('INVALID_BANNER: inputIndex');
  const { x, y, width, height } = profileRect(banner, profile);
  const startSeconds = banner.interval.startMs / 1000;
  const endSeconds = banner.interval.endMs / 1000;
  const subtitleFilter = subtitleFilename ? `,ass=${subtitleFilename}` : '';

  const layerFilter = banner.video
    ? `[${inputIndex}:${banner.streamIndex}]setpts=PTS-STARTPTS,trim=start=${banner.video.startMs / 1000}:end=${(banner.video.startMs + (banner.interval.endMs - banner.interval.startMs)) / 1000},setpts=PTS-STARTPTS+${startSeconds}/TB,fps=30,scale=iw*sar:ih,setsar=1,format=yuv444p,chromakey=0x${banner.video.key.color}:${banner.video.key.similarity}:${banner.video.key.blend},scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black@0,format=yuva444p[banner]`
    : `[${inputIndex}:${banner.streamIndex}]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black@0,format=yuva444p[banner]`;

  return [
    baseSource,
    layerFilter,
    `[base][banner]overlay=x=${x}:y=${y}:format=yuv444:alpha=straight:eval=frame:enable='gte(t,${startSeconds})*lt(t,${endSeconds})':eof_action=repeat:shortest=0,format=yuv420p${subtitleFilter}[v]`,
  ].join(';');
}
