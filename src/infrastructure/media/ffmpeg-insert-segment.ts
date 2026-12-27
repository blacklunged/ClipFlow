import {
  rotationFilter,
  type RenderProfile,
} from '../../modules/clips/render/clip-renderer.js';
import type { MediaStreamSummary } from '../../modules/sources/media-probe.js';

/**
 * Builds the video-only normalization chain for one inserted video stream.
 * Trimming and audio selection belong to the render timeline that consumes it.
 */
export function buildInsertSegmentFilter(
  inputIndex: number,
  stream: MediaStreamSummary,
  profile: RenderProfile,
  outputLabel = 'insert',
): string {
  if (!Number.isSafeInteger(inputIndex) || inputIndex < 0)
    throw new Error('INVALID_INSERT_SEGMENT: inputIndex');
  if (
    stream.kind !== 'video' ||
    stream.attachedPicture ||
    !Number.isSafeInteger(stream.index) ||
    stream.index < 0
  )
    throw new Error('INVALID_INSERT_SEGMENT: stream');
  if (
    !Number.isSafeInteger(profile.width) ||
    profile.width < 2 ||
    profile.width % 2 !== 0 ||
    !Number.isSafeInteger(profile.height) ||
    profile.height < 2 ||
    profile.height % 2 !== 0
  )
    throw new Error('INVALID_INSERT_SEGMENT: profile');
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(outputLabel))
    throw new Error('INVALID_INSERT_SEGMENT: outputLabel');
  if (
    stream.rotationDegrees !== null &&
    !Number.isFinite(stream.rotationDegrees)
  )
    throw new Error('INVALID_INSERT_SEGMENT: rotationDegrees');

  const filters = [
    `[${inputIndex}:${stream.index}]setpts=PTS-STARTPTS`,
    'scale=iw*sar:ih:flags=lanczos',
    'setsar=1',
    rotationFilter(stream.rotationDegrees),
    `scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`,
    `pad=${profile.width}:${profile.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    'setsar=1',
    'fps=30',
    'setpts=PTS-STARTPTS',
  ].join(',');
  return `${filters}[${outputLabel}]`;
}
