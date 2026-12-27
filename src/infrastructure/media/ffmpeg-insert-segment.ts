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
  validateInputAndLabels(inputIndex, stream, outputLabel);
  validateProfile(profile);
  const filters = [
    `[${inputIndex}:${stream.index}]setpts=PTS-STARTPTS,fps=30,setpts=PTS-STARTPTS`,
    'scale=iw*sar:ih:flags=lanczos',
    'setsar=1',
    rotationFilter(stream.rotationDegrees),
    `scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`,
    `pad=${profile.width}:${profile.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    'setsar=1',
  ];
  return `${filters.join(',')}[${outputLabel}]`;
}

export function buildInsertSegmentCfrFilter(
  inputIndex: number,
  stream: MediaStreamSummary,
  outputLabel: string,
): string {
  validateInputAndLabels(inputIndex, stream, outputLabel);
  return `[${inputIndex}:${stream.index}]setpts=PTS-STARTPTS,fps=30,setpts=PTS-STARTPTS[${outputLabel}]`;
}

export function buildInsertSegmentSpatialFilter(
  inputLabel: string,
  stream: MediaStreamSummary,
  profile: RenderProfile,
  outputLabel: string,
): string {
  validateLabel(inputLabel, 'inputLabel');
  validateLabel(outputLabel, 'outputLabel');
  validateStream(stream);
  validateProfile(profile);

  const filters = [
    `[${inputLabel}]scale=iw*sar:ih:flags=lanczos`,
    'setsar=1',
    rotationFilter(stream.rotationDegrees),
    `scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`,
    `pad=${profile.width}:${profile.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    'setsar=1',
  ];
  return `${filters.join(',')}[${outputLabel}]`;
}

function validateInputAndLabels(
  inputIndex: number,
  stream: MediaStreamSummary,
  outputLabel: string,
): void {
  if (!Number.isSafeInteger(inputIndex) || inputIndex < 0)
    throw new Error('INVALID_INSERT_SEGMENT: inputIndex');
  validateStream(stream);
  validateLabel(outputLabel, 'outputLabel');
}

function validateProfile(profile: RenderProfile): void {
  if (
    !Number.isSafeInteger(profile.width) ||
    profile.width < 2 ||
    profile.width % 2 !== 0 ||
    !Number.isSafeInteger(profile.height) ||
    profile.height < 2 ||
    profile.height % 2 !== 0
  )
    throw new Error('INVALID_INSERT_SEGMENT: profile');
}

function validateStream(stream: MediaStreamSummary): void {
  if (
    stream.kind !== 'video' ||
    stream.attachedPicture ||
    !Number.isSafeInteger(stream.index) ||
    stream.index < 0
  )
    throw new Error('INVALID_INSERT_SEGMENT: stream');
  if (
    stream.rotationDegrees !== null &&
    (!Number.isFinite(stream.rotationDegrees) ||
      stream.rotationDegrees % 90 !== 0)
  )
    throw new Error('INVALID_INSERT_SEGMENT: rotationDegrees');
}

function validateLabel(label: string, field: string): void {
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(label))
    throw new Error(`INVALID_INSERT_SEGMENT: ${field}`);
}
