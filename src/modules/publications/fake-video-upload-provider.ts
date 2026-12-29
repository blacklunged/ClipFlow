import {
  type GetVideoStatusInput,
  type InsertVideoInput,
  type InsertVideoOutcome,
  type VideoProcessingProgress,
  type VideoProcessingStatus,
  type VideoPrivacyStatus,
  type VideoStatusSnapshot,
  VideoUploadError,
  type VideoUploadErrorCode,
  type VideoUploadMetadata,
  type VideoUploadProvider,
  type VideoUploadStatus,
  validateVideoUploadMetadata,
} from './video-upload-provider.js';

export interface FakeVideoUploadProviderOptions {
  readonly maxUploadBytes?: number;
  readonly defaultMediaType?: string;
  readonly videoIdPrefix?: string;
  // Throw this code before any session is created (refusal before start).
  readonly rejectInsert?: VideoUploadErrorCode;
  // Return reconcile_required after consuming the source (lost response).
  readonly reconcileOnInsert?: boolean;
}

export interface FakeInsertRecord {
  readonly metadata: VideoUploadMetadata;
  readonly sizeBytes: number;
  readonly mediaType: string;
  readonly resumed: boolean;
  readonly outcome: InsertVideoOutcome;
}

// Deterministic provider for unit and integration tests. It never talks to the
// network, records every insert so a test can prove a retry did not start a
// second upload, and supports the processing/refusal/reconcile scenarios.
export class FakeVideoUploadProvider implements VideoUploadProvider {
  readonly platform = 'youtube' as const;
  readonly maxUploadBytes: number;
  readonly defaultMediaType: string;
  private readonly videoIdPrefix: string;
  private readonly rejectInsert: VideoUploadErrorCode | undefined;
  private readonly reconcileOnInsert: boolean;
  private readonly statuses = new Map<string, VideoStatusSnapshot>();
  private counter = 0;
  private readonly records: FakeInsertRecord[] = [];

  constructor(options: FakeVideoUploadProviderOptions = {}) {
    this.maxUploadBytes = options.maxUploadBytes ?? 256 * 1024 * 1024 * 1024;
    this.defaultMediaType = options.defaultMediaType ?? 'video/mp4';
    this.videoIdPrefix = options.videoIdPrefix ?? 'fake-video';
    this.rejectInsert = options.rejectInsert;
    this.reconcileOnInsert = options.reconcileOnInsert ?? false;
  }

  get insertCount(): number {
    return this.records.length;
  }

  get inserts(): readonly FakeInsertRecord[] {
    return this.records;
  }

  peekStatus(videoId: string): VideoStatusSnapshot | undefined {
    return this.statuses.get(videoId);
  }

  setStatus(snapshot: VideoStatusSnapshot): void {
    this.statuses.set(snapshot.videoId, snapshot);
  }

  // Simulate a later processing result for an already-inserted video.
  advanceProcessing(
    videoId: string,
    update: {
      uploadStatus?: VideoUploadStatus;
      processingStatus?: VideoProcessingStatus | null;
      processingProgress?: VideoProcessingProgress | null;
      privacyStatus?: VideoPrivacyStatus | null;
    },
  ): VideoStatusSnapshot {
    const current = this.statuses.get(videoId);
    if (!current)
      throw new VideoUploadError('YOUTUBE_NOT_FOUND', 'unknown videoId');
    const next: VideoStatusSnapshot = {
      ...current,
      uploadStatus: update.uploadStatus ?? current.uploadStatus,
      processingStatus:
        update.processingStatus === undefined
          ? current.processingStatus
          : update.processingStatus,
      processingProgress:
        update.processingProgress === undefined
          ? current.processingProgress
          : update.processingProgress,
      privacyStatus:
        update.privacyStatus === undefined
          ? current.privacyStatus
          : update.privacyStatus,
    };
    this.statuses.set(videoId, next);
    return next;
  }

  async insertVideo(input: InsertVideoInput): Promise<InsertVideoOutcome> {
    validateVideoUploadMetadata(input.metadata);
    const sizeBytes = input.source.sizeBytes;
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0)
      throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'sizeBytes');
    if (sizeBytes > this.maxUploadBytes)
      throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'sizeBytes');
    if (input.accessToken.length === 0)
      throw new VideoUploadError('YOUTUBE_AUTH_REQUIRED', 'accessToken');
    if (!input.resume && this.rejectInsert)
      throw new VideoUploadError(this.rejectInsert, 'fake');

    const consumed = await drain(input);
    if (consumed !== sizeBytes)
      throw new VideoUploadError(
        'YOUTUBE_PROVIDER_RESPONSE_INVALID',
        'sizeBytes',
      );

    if (this.reconcileOnInsert && !input.resume) {
      this.counter += 1;
      const outcome: InsertVideoOutcome = {
        kind: 'reconcile_required',
        sessionUri: `fake-session-${this.counter}`,
        bytesUploaded: sizeBytes,
      };
      this.records.push({
        metadata: input.metadata,
        sizeBytes,
        mediaType: input.source.mediaType,
        resumed: false,
        outcome,
      });
      return outcome;
    }

    this.counter += 1;
    const videoId = `${this.videoIdPrefix}-${this.counter}`;
    const snapshot: VideoStatusSnapshot = {
      videoId,
      uploadStatus: 'uploaded',
      failureReason: null,
      rejectionReason: null,
      processingStatus: 'processing',
      processingFailureReason: null,
      processingProgress: {
        partsTotal: 1,
        partsProcessed: 0,
        timeLeftMs: 0,
      },
      privacyStatus: input.metadata.privacyStatus,
    };
    this.statuses.set(videoId, snapshot);
    const outcome: InsertVideoOutcome = {
      kind: 'inserted',
      videoId,
      uploadStatus: 'uploaded',
    };
    this.records.push({
      metadata: input.metadata,
      sizeBytes,
      mediaType: input.source.mediaType,
      resumed: input.resume !== undefined,
      outcome,
    });
    return outcome;
  }

  async getVideoStatus(
    input: GetVideoStatusInput,
  ): Promise<VideoStatusSnapshot | undefined> {
    if (input.accessToken.length === 0)
      throw new VideoUploadError('YOUTUBE_AUTH_REQUIRED', 'accessToken');
    return this.statuses.get(input.videoId);
  }
}

async function drain(input: InsertVideoInput): Promise<number> {
  let total = 0;
  for await (const chunk of input.source.open(input.signal)) {
    total += chunk.byteLength;
  }
  return total;
}
