export const PREVIEW_KINDS = [
  'frame_index',
  'frame',
  'thumbnail',
  'source_window',
] as const;

export type PreviewKind = (typeof PREVIEW_KINDS)[number];
export type PreviewDirection = 'previous' | 'next';

export const SOURCE_WINDOW_PROFILE = 'source-window-360p' as const;
export type SourceWindowProfile = typeof SOURCE_WINDOW_PROFILE;

export const SOURCE_WINDOW_MIN_DURATION_MS = 250;
export const SOURCE_WINDOW_MAX_DURATION_MS = 15_000;
export const SOURCE_WINDOW_MAX_WIDTH = 640;
export const SOURCE_WINDOW_MAX_HEIGHT = 360;
export const SOURCE_WINDOW_VIDEO_BITRATE_KBPS = 400;
export const SOURCE_WINDOW_AUDIO_BITRATE_KBPS = 96;

export const PREVIEW_CACHE_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const PREVIEW_CACHE_MIN_TTL_MS = 1;
export const PREVIEW_CACHE_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const MAX_THUMBNAIL_POSITIONS = 12;
export const MIN_THUMBNAIL_DIMENSION = 32;
export const MAX_THUMBNAIL_DIMENSION = 1280;
export const MAX_THUMBNAIL_PIXELS = 1_000_000;
export const EXACT_FRAME_MAX_WIDTH = 720;

export interface PreviewTimeRange {
  readonly startMs: number;
  readonly endMs: number;
}

export interface PreviewFrameRequest {
  readonly sourceArtifactId: string;
  readonly positionMs: number;
  readonly direction: PreviewDirection;
}

export interface PreviewThumbnailRequest {
  readonly sourceArtifactId: string;
  readonly positionsMs: readonly number[];
  readonly width: number;
  readonly height: number;
}

export interface SourceWindowRequest {
  readonly sourceArtifactId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly profile?: SourceWindowProfile;
}

export interface PreviewAssetMetadata {
  readonly previewId: string;
  readonly sourceArtifactId: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly width: number;
  readonly height: number;
  readonly cached: boolean;
  readonly contentUrl: string;
}

export interface PreviewFrameMetadata extends PreviewAssetMetadata {
  readonly positionMs: number;
  readonly timestampMs: number;
  readonly frameIndex: number;
  readonly totalFrames: number;
}

export interface PreviewThumbnailMetadata extends PreviewAssetMetadata {
  readonly positionMs: number;
  readonly actualTimestampMs: number;
  readonly frameIndex: number;
  readonly totalFrames: number;
}

export interface SourceWindowQuality {
  readonly profile: SourceWindowProfile;
  readonly width: number;
  readonly height: number;
  readonly videoBitrateKbps: number | null;
  readonly audioBitrateKbps: number | null;
  readonly hasAudio: boolean;
}

export interface SourceWindowMetadata {
  readonly previewId: string;
  readonly sourceArtifactId: string;
  readonly requested: PreviewTimeRange;
  readonly actual: PreviewTimeRange;
  readonly offsetMs: number;
  readonly durationMs: number;
  readonly sizeBytes: number;
  readonly mediaType: 'video/mp4';
  readonly quality: SourceWindowQuality;
  readonly cached: boolean;
  readonly contentUrl: string;
}

export function sourceWindowContentUrl(
  workId: string,
  previewId: string,
): string {
  return `/api/v1/works/${encodeURIComponent(workId)}/previews/source-windows/${encodeURIComponent(previewId)}/content`;
}

export function previewAssetContentUrl(
  workId: string,
  previewId: string,
): string {
  return `/api/v1/works/${encodeURIComponent(workId)}/previews/assets/${encodeURIComponent(previewId)}/content`;
}
