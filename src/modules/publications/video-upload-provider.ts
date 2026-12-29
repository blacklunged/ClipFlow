// Upload and observation port for the approved clip bytes. The publishing
// module depends only on this interface; Google-specific HTTP lives in
// src/infrastructure/http/google-youtube-upload-provider.ts and tests use the
// deterministic fake. Tokens and the resumable session URI are inputs and
// outputs here and must never be logged by an adapter.

export const VIDEO_PRIVACY_STATUSES = [
  'public',
  'private',
  'unlisted',
] as const;
export type VideoPrivacyStatus = (typeof VIDEO_PRIVACY_STATUSES)[number];

export const VIDEO_UPLOAD_STATUSES = [
  'uploaded',
  'processed',
  'failed',
  'rejected',
  'deleted',
] as const;
export type VideoUploadStatus = (typeof VIDEO_UPLOAD_STATUSES)[number];

export const VIDEO_PROCESSING_STATUSES = [
  'processing',
  'succeeded',
  'failed',
  'terminated',
] as const;
export type VideoProcessingStatus = (typeof VIDEO_PROCESSING_STATUSES)[number];

export const VIDEO_UPLOAD_ERROR_CODES = [
  'YOUTUBE_BAD_REQUEST',
  'YOUTUBE_AUTH_REQUIRED',
  'YOUTUBE_FORBIDDEN',
  'YOUTUBE_QUOTA_EXCEEDED',
  'YOUTUBE_UPLOAD_LIMIT',
  'YOUTUBE_NOT_FOUND',
  'YOUTUBE_TRANSIENT',
  'YOUTUBE_PROVIDER_RESPONSE_INVALID',
  'YOUTUBE_UPLOAD_ABORTED',
] as const;
export type VideoUploadErrorCode = (typeof VIDEO_UPLOAD_ERROR_CODES)[number];

export class VideoUploadError extends Error {
  constructor(
    readonly code: VideoUploadErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'VideoUploadError';
  }
}

// Writable fields fixed by B05.01 (docs/contracts/youtube-data-api.md §3.1).
export interface VideoUploadMetadata {
  readonly title: string;
  readonly description: string | null;
  readonly tags: readonly string[];
  readonly categoryId: string | null;
  readonly defaultLanguage: string | null;
  readonly defaultAudioLanguage: string | null;
  readonly privacyStatus: VideoPrivacyStatus;
  readonly publishAtUtc: string | null;
  readonly selfDeclaredMadeForKids: boolean;
  readonly containsSyntheticMedia: boolean;
  readonly notifySubscribers: boolean;
}

// Streaming view of the approved bytes. The adapter never receives a public
// URL, a local path or an object key; open() yields 1 MiB-or-smaller chunks.
export interface VideoUploadSource {
  readonly sizeBytes: number;
  readonly mediaType: string;
  open(signal?: AbortSignal): AsyncIterable<Uint8Array>;
}

export interface InsertVideoResume {
  readonly sessionUri: string;
  readonly bytesUploaded: number;
}

export interface InsertVideoInput {
  readonly accessToken: string;
  readonly metadata: VideoUploadMetadata;
  readonly source: VideoUploadSource;
  readonly signal?: AbortSignal;
  // When present the adapter continues an existing resumable session instead
  // of opening a new one. Used only by reconciliation (B05.06).
  readonly resume?: InsertVideoResume;
}

export type InsertVideoOutcome =
  | {
      readonly kind: 'inserted';
      readonly videoId: string;
      readonly uploadStatus: VideoUploadStatus;
    }
  | {
      // The outcome is unknown (timeout or lost response after the upload
      // started). The caller must persist sessionUri and reconcile later; a
      // second insert is never started automatically.
      readonly kind: 'reconcile_required';
      readonly sessionUri: string;
      readonly bytesUploaded: number;
    };

export interface VideoProcessingProgress {
  readonly partsTotal: number;
  readonly partsProcessed: number;
  readonly timeLeftMs: number;
}

export interface VideoStatusSnapshot {
  readonly videoId: string;
  readonly uploadStatus: VideoUploadStatus;
  readonly failureReason: string | null;
  readonly rejectionReason: string | null;
  readonly processingStatus: VideoProcessingStatus | null;
  readonly processingFailureReason: string | null;
  readonly processingProgress: VideoProcessingProgress | null;
  readonly privacyStatus: VideoPrivacyStatus | null;
}

export interface GetVideoStatusInput {
  readonly accessToken: string;
  readonly videoId: string;
  readonly signal?: AbortSignal;
}

export interface VideoUploadProvider {
  readonly platform: 'youtube';
  // 256 GiB per the fixed contract; adapters must reject anything larger
  // before starting a resumable session.
  readonly maxUploadBytes: number;
  readonly defaultMediaType: string;
  insertVideo(input: InsertVideoInput): Promise<InsertVideoOutcome>;
  getVideoStatus(
    input: GetVideoStatusInput,
  ): Promise<VideoStatusSnapshot | undefined>;
}

export function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// Reject metadata the platform would refuse before any network call is made.
export function validateVideoUploadMetadata(
  metadata: VideoUploadMetadata,
): VideoUploadMetadata {
  const title = metadata.title;
  if (title.length < 1 || title.length > 100 || hasControlCharacters(title))
    throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'title');
  if (
    metadata.description !== null &&
    (metadata.description.length > 5000 ||
      hasControlCharacters(metadata.description))
  )
    throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'description');
  let tagLength = 0;
  for (const tag of metadata.tags) {
    if (tag.length === 0 || hasControlCharacters(tag))
      throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'tags');
    tagLength += tag.length + 1;
  }
  if (tagLength > 500)
    throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'tags');
  if (!VIDEO_PRIVACY_STATUSES.includes(metadata.privacyStatus))
    throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'privacyStatus');
  for (const value of [
    metadata.categoryId,
    metadata.defaultLanguage,
    metadata.defaultAudioLanguage,
  ]) {
    if (value !== null && (value.length === 0 || hasControlCharacters(value)))
      throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'metadata');
  }
  for (const value of [
    metadata.selfDeclaredMadeForKids,
    metadata.containsSyntheticMedia,
    metadata.notifySubscribers,
  ]) {
    if (typeof value !== 'boolean')
      throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'metadata');
  }
  if (metadata.publishAtUtc !== null) {
    const parsed = Date.parse(metadata.publishAtUtc);
    if (!Number.isFinite(parsed) || !metadata.publishAtUtc.endsWith('Z'))
      throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'publishAtUtc');
  }
  return metadata;
}

// Map a platform upload/processing pair onto a publication-weighted outcome.
// A rejected upload or terminated processing is a platform restriction; a
// failed upload or processing is a terminal technical failure.
export function classifyVideoStatus(
  snapshot: VideoStatusSnapshot,
): 'processing' | 'published' | 'failed' | 'restricted' {
  if (snapshot.uploadStatus === 'rejected') return 'restricted';
  if (snapshot.uploadStatus === 'deleted') return 'restricted';
  if (snapshot.processingStatus === 'terminated') return 'restricted';
  if (snapshot.uploadStatus === 'failed') return 'failed';
  if (snapshot.processingStatus === 'failed') return 'failed';
  if (
    snapshot.uploadStatus === 'processed' &&
    (snapshot.processingStatus === null ||
      snapshot.processingStatus === 'succeeded')
  )
    return 'published';
  return 'processing';
}
