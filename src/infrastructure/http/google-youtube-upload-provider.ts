import {
  type GetVideoStatusInput,
  type InsertVideoInput,
  type InsertVideoOutcome,
  type VideoProcessingProgress,
  type VideoProcessingStatus,
  type VideoPrivacyStatus,
  type VideoStatusSnapshot,
  VideoUploadError,
  type VideoUploadMetadata,
  type VideoUploadProvider,
  type VideoUploadStatus,
  validateVideoUploadMetadata,
} from '../../modules/publications/video-upload-provider.js';

// Endpoints fixed by B05.01 (docs/contracts/youtube-data-api.md). Tokens and
// the resumable session URI never reach the logs; only safe codes are reported.
const DEFAULT_UPLOAD_ENDPOINT =
  'https://www.googleapis.com/upload/youtube/v3/videos';
const DEFAULT_API_ENDPOINT = 'https://www.googleapis.com/youtube/v3/videos';
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024 * 1024;

export interface GoogleYouTubeUploadProviderOptions {
  readonly uploadEndpoint?: string;
  readonly apiEndpoint?: string;
  readonly defaultMediaType?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

interface VideoInsertResponse {
  readonly id?: unknown;
  readonly status?: { readonly uploadStatus?: unknown };
}

interface VideoListResponse {
  readonly items?: unknown;
}

export class GoogleYouTubeUploadProvider implements VideoUploadProvider {
  readonly platform = 'youtube' as const;
  readonly maxUploadBytes = MAX_UPLOAD_BYTES;
  readonly defaultMediaType: string;
  private readonly uploadEndpoint: string;
  private readonly apiEndpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GoogleYouTubeUploadProviderOptions = {}) {
    this.uploadEndpoint = options.uploadEndpoint ?? DEFAULT_UPLOAD_ENDPOINT;
    this.apiEndpoint = options.apiEndpoint ?? DEFAULT_API_ENDPOINT;
    this.defaultMediaType = options.defaultMediaType ?? 'video/mp4';
    this.timeoutMs = options.timeoutMs ?? 60 * 60_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async insertVideo(input: InsertVideoInput): Promise<InsertVideoOutcome> {
    const metadata = validateVideoUploadMetadata(input.metadata);
    const sizeBytes = input.source.sizeBytes;
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0)
      throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'sizeBytes');
    if (sizeBytes > this.maxUploadBytes)
      throw new VideoUploadError('YOUTUBE_BAD_REQUEST', 'sizeBytes');
    if (input.accessToken.length === 0)
      throw new VideoUploadError('YOUTUBE_AUTH_REQUIRED', 'accessToken');

    const mediaType = input.source.mediaType || this.defaultMediaType;
    const session = input.resume;
    const sessionUri = session
      ? session.sessionUri
      : await this.startSession({
          accessToken: input.accessToken,
          metadata,
          sizeBytes,
          mediaType,
          signal: input.signal,
        });
    const offsetBytes = session?.bytesUploaded ?? 0;

    return this.uploadBytes({
      accessToken: input.accessToken,
      source: input.source,
      mediaType,
      sessionUri,
      offsetBytes,
      sizeBytes,
      signal: input.signal,
    });
  }

  async getVideoStatus(
    input: GetVideoStatusInput,
  ): Promise<VideoStatusSnapshot | undefined> {
    const url = new URL(this.apiEndpoint);
    url.searchParams.set('part', 'status,processingDetails,snippet');
    url.searchParams.set('id', input.videoId);
    const response = await this.request(
      url.toString(),
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${input.accessToken}` },
      },
      input.signal,
    );
    if (response.status === 404) return undefined;
    if (!response.ok)
      throw await this.errorFromResponse(response, 'YOUTUBE_TRANSIENT');
    const payload = (await response.json().catch(() => undefined)) as
      | VideoListResponse
      | undefined;
    const item = Array.isArray(payload?.items) ? payload?.items[0] : undefined;
    if (!item || typeof item !== 'object') return undefined;
    return parseVideoStatus(input.videoId, item as Record<string, unknown>);
  }

  private async startSession(input: {
    readonly accessToken: string;
    readonly metadata: VideoUploadMetadata;
    readonly sizeBytes: number;
    readonly mediaType: string;
    readonly signal?: AbortSignal;
  }): Promise<string> {
    const url = new URL(this.uploadEndpoint);
    url.searchParams.set('uploadType', 'resumable');
    url.searchParams.set('part', 'snippet,status');
    const response = await this.request(
      url.toString(),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Length': String(input.sizeBytes),
          'X-Upload-Content-Type': input.mediaType,
        },
        body: JSON.stringify(videoResource(input.metadata)),
      },
      input.signal,
    );
    if (!response.ok)
      throw await this.errorFromResponse(response, 'YOUTUBE_TRANSIENT');
    const location = response.headers.get('location');
    if (!location)
      throw new VideoUploadError(
        'YOUTUBE_PROVIDER_RESPONSE_INVALID',
        'location',
      );
    return location;
  }

  private async uploadBytes(input: {
    readonly accessToken: string;
    readonly source: InsertVideoInput['source'];
    readonly mediaType: string;
    readonly sessionUri: string;
    readonly offsetBytes: number;
    readonly sizeBytes: number;
    readonly signal?: AbortSignal;
  }): Promise<InsertVideoOutcome> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${input.accessToken}`,
      'Content-Type': input.mediaType,
      'Content-Length': String(input.sizeBytes - input.offsetBytes),
    };
    if (input.offsetBytes > 0)
      headers['Content-Range'] =
        `bytes ${input.offsetBytes}-${input.sizeBytes - 1}/${input.sizeBytes}`;

    let response: Response;
    try {
      response = await this.request(
        input.sessionUri,
        {
          method: 'PUT',
          headers,
          body: toReadableStream(input.source.open(input.signal)),
          duplex: 'half',
        } as RequestInit & { duplex: 'half' },
        input.signal,
      );
    } catch (error) {
      if (isAbort(error)) throw error;
      // The session started but the outcome is unknown; never retry blindly.
      return {
        kind: 'reconcile_required',
        sessionUri: input.sessionUri,
        bytesUploaded: input.offsetBytes,
      };
    }
    if (response.status === 308) {
      return {
        kind: 'reconcile_required',
        sessionUri: input.sessionUri,
        bytesUploaded: lastByteReceived(response) ?? input.offsetBytes,
      };
    }
    if (!response.ok)
      throw await this.errorFromResponse(response, 'YOUTUBE_TRANSIENT');
    const payload = (await response.json().catch(() => undefined)) as
      | VideoInsertResponse
      | undefined;
    if (!payload || typeof payload.id !== 'string' || payload.id.length === 0)
      throw new VideoUploadError('YOUTUBE_PROVIDER_RESPONSE_INVALID', 'id');
    const uploadStatus = parseUploadStatus(payload.status?.uploadStatus);
    return {
      kind: 'inserted',
      videoId: payload.id,
      uploadStatus: uploadStatus ?? 'uploaded',
    };
  }

  private async request(
    url: string,
    init: RequestInit,
    external?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    external?.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (external?.aborted) throw abortError();
      throw new VideoUploadError(
        'YOUTUBE_TRANSIENT',
        error instanceof Error ? error.name : undefined,
      );
    } finally {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    }
  }

  private async errorFromResponse(
    response: Response,
    fallback: 'YOUTUBE_TRANSIENT',
  ): Promise<VideoUploadError> {
    const reason = await readErrorReason(response);
    if (response.status === 401)
      return new VideoUploadError('YOUTUBE_AUTH_REQUIRED');
    if (response.status === 403) {
      if (reason === 'quotaExceeded')
        return new VideoUploadError('YOUTUBE_QUOTA_EXCEEDED');
      if (reason === 'uploadLimitExceeded')
        return new VideoUploadError('YOUTUBE_UPLOAD_LIMIT');
      return new VideoUploadError('YOUTUBE_FORBIDDEN');
    }
    if (response.status === 400)
      return new VideoUploadError('YOUTUBE_BAD_REQUEST', reason);
    if (response.status === 404)
      return new VideoUploadError('YOUTUBE_NOT_FOUND');
    if (response.status >= 500) return new VideoUploadError(fallback);
    return new VideoUploadError(fallback, reason);
  }
}

function videoResource(metadata: VideoUploadMetadata): Record<string, unknown> {
  const snippet: Record<string, unknown> = { title: metadata.title };
  if (metadata.description !== null) snippet.description = metadata.description;
  if (metadata.tags.length > 0) snippet.tags = [...metadata.tags];
  if (metadata.categoryId !== null) snippet.categoryId = metadata.categoryId;
  if (metadata.defaultLanguage !== null)
    snippet.defaultLanguage = metadata.defaultLanguage;
  if (metadata.defaultAudioLanguage !== null)
    snippet.defaultAudioLanguage = metadata.defaultAudioLanguage;
  const status: Record<string, unknown> = {
    privacyStatus: metadata.privacyStatus,
    selfDeclaredMadeForKids: metadata.selfDeclaredMadeForKids,
    containsSyntheticMedia: metadata.containsSyntheticMedia,
  };
  if (metadata.publishAtUtc !== null) status.publishAt = metadata.publishAtUtc;
  return { snippet, status };
}

function parseVideoStatus(
  videoId: string,
  item: Record<string, unknown>,
): VideoStatusSnapshot {
  const status = asRecord(item.status) ?? {};
  const details = asRecord(item.processingDetails) ?? {};
  const progress = asRecord(details.processingProgress);
  return {
    videoId,
    uploadStatus: parseUploadStatus(status.uploadStatus) ?? 'uploaded',
    failureReason: asString(status.failureReason),
    rejectionReason: asString(status.rejectionReason),
    processingStatus: parseProcessingStatus(details.processingStatus),
    processingFailureReason: asString(details.processingFailureReason),
    processingProgress: parseProgress(progress),
    privacyStatus: parsePrivacy(status.privacyStatus),
  };
}

function parseProgress(
  value: Record<string, unknown> | undefined,
): VideoProcessingProgress | null {
  if (!value) return null;
  const partsTotal = asInteger(value.partsTotal);
  const partsProcessed = asInteger(value.partsProcessed);
  const timeLeftMs = asInteger(value.timeLeftMs);
  if (partsTotal === null || partsProcessed === null || timeLeftMs === null)
    return null;
  return { partsTotal, partsProcessed, timeLeftMs };
}

function parseUploadStatus(value: unknown): VideoUploadStatus | null {
  return value === 'uploaded' ||
    value === 'processed' ||
    value === 'failed' ||
    value === 'rejected' ||
    value === 'deleted'
    ? value
    : null;
}

function parseProcessingStatus(value: unknown): VideoProcessingStatus | null {
  return value === 'processing' ||
    value === 'succeeded' ||
    value === 'failed' ||
    value === 'terminated'
    ? value
    : null;
}

function parsePrivacy(value: unknown): VideoPrivacyStatus | null {
  return value === 'public' || value === 'private' || value === 'unlisted'
    ? value
    : null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value)
    ? value
    : null;
}

async function readErrorReason(
  response: Response,
): Promise<string | undefined> {
  try {
    const payload = (await response.json()) as {
      error?: { errors?: readonly { reason?: unknown }[] };
    };
    const reason = payload.error?.errors?.[0]?.reason;
    return typeof reason === 'string' ? reason : undefined;
  } catch {
    return undefined;
  }
}

function lastByteReceived(response: Response): number | null {
  const range = response.headers.get('range');
  if (!range) return null;
  const match = /bytes=0-(\d+)/.exec(range);
  return match ? Number(match[1]) + 1 : null;
}

function toReadableStream(
  iterable: AsyncIterable<Uint8Array>,
): ReadableStream<Uint8Array> {
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      await iterator.return?.(reason);
    },
  });
}

function isAbort(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}
