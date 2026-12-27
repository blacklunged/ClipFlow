import type { BannerRenderLayer } from '../../modules/clips/render/clip-renderer.js';
import type { RenderProfile } from '../../modules/clips/render/clip-renderer.js';

const BANNER_CANVAS_WIDTH = 1080;
const BANNER_CANVAS_HEIGHT = 1920;

function finiteInteger(value: number, minimum: number): boolean {
  return Number.isSafeInteger(value) && value >= minimum;
}

export function validatePngBannerLayer(banner: BannerRenderLayer): void {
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
    x + width > BANNER_CANVAS_WIDTH ||
    y + height > BANNER_CANVAS_HEIGHT
  )
    throw new Error('INVALID_BANNER: rect');
  if (banner.video !== undefined) throw new Error('BANNER_VIDEO_UNSUPPORTED');
}

export function buildPngBannerOverlay(
  baseFilter: string,
  banner: BannerRenderLayer,
  profile: RenderProfile,
  subtitleFilename?: string,
): string {
  validatePngBannerLayer(banner);
  const scale = profile.width / BANNER_CANVAS_WIDTH;
  const { x, y, width, height } = banner.rect;
  const startSeconds = banner.interval.startMs / 1000;
  const endSeconds = banner.interval.endMs / 1000;
  const subtitleFilter = subtitleFilename ? `,ass=${subtitleFilename}` : '';

  return [
    `[0:v:0]${baseFilter},format=yuv444p[base]`,
    `[1:${banner.streamIndex}]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${width * scale}:${height * scale}:flags=lanczos,format=yuva444p[banner]`,
    `[base][banner]overlay=x=${x * scale}:y=${y * scale}:format=yuv444:alpha=straight:eval=frame:enable='gte(t,${startSeconds})*lt(t,${endSeconds})':eof_action=repeat:shortest=0,format=yuv420p${subtitleFilter}[v]`,
  ].join(';');
}
