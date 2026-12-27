import {
  BANNER_CANVAS,
  type BannerRect,
} from '../../modules/clips/composition/banner-settings.js';
import type { InsertSettings } from '../../modules/clips/composition/insert-settings.js';
import {
  rotationFilter,
  type RenderProfile,
} from '../../modules/clips/render/clip-renderer.js';
import type { MediaStreamSummary } from '../../modules/sources/media-probe.js';

export interface InsertKeyLayerPlan {
  filter: string;
  rect: BannerRect;
}

function profileRect(rect: BannerRect, profile: RenderProfile): BannerRect {
  const left = Math.round((rect.x * profile.width) / BANNER_CANVAS.width);
  const top = Math.round((rect.y * profile.height) / BANNER_CANVAS.height);
  const right = Math.round(
    ((rect.x + rect.width) * profile.width) / BANNER_CANVAS.width,
  );
  const bottom = Math.round(
    ((rect.y + rect.height) * profile.height) / BANNER_CANVAS.height,
  );
  return {
    x: Math.max(0, Math.min(profile.width - 1, left)),
    y: Math.max(0, Math.min(profile.height - 1, top)),
    width: Math.max(1, Math.min(profile.width, right) - left),
    height: Math.max(1, Math.min(profile.height, bottom) - top),
  };
}

function validateKey(
  key: NonNullable<InsertSettings['chromaKey']>,
  profile: RenderProfile,
): void {
  const { rect, key: colorKey } = key;
  if (
    ![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) ||
    rect.x < 0 ||
    rect.y < 0 ||
    rect.width < 1 ||
    rect.height < 1 ||
    rect.x + rect.width > BANNER_CANVAS.width ||
    rect.y + rect.height > BANNER_CANVAS.height
  )
    throw new Error('INVALID_INSERTION: chromaKey.rect');
  if (
    !/^[0-9a-f]{6}$/i.test(colorKey.color) ||
    !Number.isFinite(colorKey.similarity) ||
    colorKey.similarity < 0.01 ||
    colorKey.similarity > 1 ||
    !Number.isFinite(colorKey.blend) ||
    colorKey.blend < 0 ||
    colorKey.blend > 1
  )
    throw new Error('INVALID_INSERTION: chromaKey.key');
  if (
    profile.width < 2 ||
    profile.height < 2 ||
    !Number.isSafeInteger(profile.width) ||
    !Number.isSafeInteger(profile.height)
  )
    throw new Error('INVALID_INSERTION: profile');
}

export function buildInsertKeyLayerFilter(
  inputLabel: string,
  stream: MediaStreamSummary,
  profile: RenderProfile,
  chromaKey: NonNullable<InsertSettings['chromaKey']>,
  outputLabel = 'insertKey',
): InsertKeyLayerPlan {
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(inputLabel))
    throw new Error('INVALID_INSERTION: chromaKey.inputLabel');
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(outputLabel))
    throw new Error('INVALID_INSERTION: chromaKey.outputLabel');
  if (
    stream.kind !== 'video' ||
    stream.attachedPicture ||
    (stream.rotationDegrees !== null &&
      (!Number.isFinite(stream.rotationDegrees) ||
        stream.rotationDegrees % 90 !== 0))
  )
    throw new Error('INVALID_INSERTION: chromaKey.stream');
  validateKey(chromaKey, profile);

  const rect = profileRect(chromaKey.rect, profile);
  const { color, similarity, blend } = chromaKey.key;
  return {
    rect,
    filter: [
      `[${inputLabel}]scale=iw*sar:ih:flags=lanczos,setsar=1,${rotationFilter(stream.rotationDegrees)},format=rgba,colorkey=0x${color}:${similarity}:${blend}`,
      `scale=${rect.width}:${rect.height}:force_original_aspect_ratio=decrease:flags=lanczos`,
      `pad=${rect.width}:${rect.height}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
      `format=yuva444p[${outputLabel}]`,
    ].join(','),
  };
}
