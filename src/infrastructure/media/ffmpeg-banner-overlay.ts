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
  if (banner.video && !finiteInteger(banner.video.startMs, 0))
    throw new Error('INVALID_BANNER: video.startMs');
  const key = banner.video?.key ?? banner.key;
  if (key) {
    const field = banner.video ? 'video.key' : 'key';
    if (!/^[0-9a-f]{6}$/i.test(key.color))
      throw new Error(`INVALID_BANNER: ${field}.color`);
    if (
      !Number.isFinite(key.similarity) ||
      key.similarity < 0.01 ||
      key.similarity > 1
    )
      throw new Error(`INVALID_BANNER: ${field}.similarity`);
    if (!Number.isFinite(key.blend) || key.blend < 0 || key.blend > 1)
      throw new Error(`INVALID_BANNER: ${field}.blend`);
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
  const visible = `gte(t,${startSeconds})*lt(t,${endSeconds})`;
  const key = banner.video?.key;
  const keyFilter = key
    ? `format=yuv444p,chromakey=0x${key.color}:${key.similarity}:${key.blend}`
    : 'format=yuva444p';

  const imageKey = banner.key
    ? `format=rgba,colorkey=0x${banner.key.color}:${banner.key.similarity}:${banner.key.blend},`
    : '';
  const layerFilter = banner.video
    ? `[${inputIndex}:${banner.streamIndex}]setpts=PTS-STARTPTS,trim=start=${banner.video.startMs / 1000}:end=${(banner.video.startMs + (banner.interval.endMs - banner.interval.startMs)) / 1000},setpts=PTS-STARTPTS+${startSeconds}/TB,fps=30,scale=iw*sar:ih,setsar=1,${keyFilter},scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black@0,format=yuva444p[banner]`
    : `[${inputIndex}:${banner.streamIndex}]trim=end_frame=1,setpts=PTS-STARTPTS,${imageKey}scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black@0,format=yuva444p[banner]`;

  return [
    baseSource,
    layerFilter,
    `[base][banner]overlay=x=${x}:y=${y}:format=yuv444:alpha=straight:eval=frame:enable='${visible}':eof_action=repeat:shortest=0,format=yuv420p${subtitleFilter}[v]`,
  ].join(';');
}
