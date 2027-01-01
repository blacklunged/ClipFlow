import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MediaCatalogService } from '../../modules/sources/media-catalog.js';
import type { ObjectMaterializer } from '../../modules/sources/object-materializer.js';
import type { SourcePreviewService } from '../../modules/sources/previews/source-preview-service.js';
import type { FfmpegExecutor } from './ffmpeg-executor.js';

const THUMBNAIL_WIDTH = 384;
const THUMBNAIL_HEIGHT = 216;
const CLIP_THUMBNAIL_WIDTH = 216;
const CLIP_THUMBNAIL_HEIGHT = 384;
const MAX_THUMBNAIL_BYTES = 512 * 1024;

export interface MediaThumbnailResult {
  readonly bytes: Buffer;
  readonly mediaType: 'image/jpeg';
  readonly etag: string;
  readonly width: number;
  readonly height: number;
}

export class MediaThumbnailService {
  private readonly cache = new Map<string, MediaThumbnailResult>();

  constructor(
    private readonly catalog: MediaCatalogService,
    private readonly materializer: ObjectMaterializer,
    private readonly previews: SourcePreviewService,
    private readonly ffmpeg: FfmpegExecutor,
  ) {}

  async get(
    actorId: string,
    artifactId: string,
    signal?: AbortSignal,
    positionMs?: number,
  ): Promise<MediaThumbnailResult> {
    const media = await this.catalog.getStoredMedia(actorId, artifactId);
    if (!media) throw new MediaThumbnailError('MEDIA_NOT_FOUND');
    const isClip = media.link.role === 'clip';
    const isVideo = media.artifact.mediaType?.startsWith('video/') ?? false;
    const isImage = media.artifact.mediaType?.startsWith('image/') ?? false;
    if (isVideo && media.link.role === 'video' && positionMs === undefined) {
      const [thumbnail] = await this.previews.thumbnails({
        workId: media.link.workId,
        actorId,
        sourceArtifactId: artifactId,
        positionsMs: [0],
        width: THUMBNAIL_WIDTH,
        height: THUMBNAIL_HEIGHT,
        ...(signal ? { signal } : {}),
      });
      if (!thumbnail) throw new MediaThumbnailError('THUMBNAIL_UNAVAILABLE');
      return {
        bytes: thumbnail.bytes,
        mediaType: 'image/jpeg',
        etag: `"${thumbnail.previewId}"`,
        width: thumbnail.width,
        height: thumbnail.height,
      };
    }
    if (!isImage && !(isVideo && (isClip || positionMs !== undefined)))
      throw new MediaThumbnailError('THUMBNAIL_UNAVAILABLE');
    const width = isClip ? CLIP_THUMBNAIL_WIDTH : THUMBNAIL_WIDTH;
    const height = isClip ? CLIP_THUMBNAIL_HEIGHT : THUMBNAIL_HEIGHT;
    const seek = isVideo ? (positionMs ?? 500) : undefined;
    const cacheKey = `${media.artifact.sha256}:${width}x${height}:${seek ?? 'image'}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    const inputPath = await this.materializer.materialize(
      media.artifact,
      signal,
    );
    const directory = await mkdtemp(join(tmpdir(), 'clipflow-media-thumb-'));
    const outputPath = join(directory, 'thumbnail.jpg');
    try {
      await this.ffmpeg.run(
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-threads',
          '1',
          '-filter_threads',
          '1',
          ...(seek === undefined ? [] : ['-ss', String(seek / 1000)]),
          '-i',
          inputPath,
          '-map',
          '0:v:0',
          '-vf',
          `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,format=yuvj420p`,
          '-frames:v',
          '1',
          '-q:v',
          '5',
          '-an',
          '-sn',
          '-dn',
          '-y',
          outputPath,
        ],
        {
          timeoutMs: 30_000,
          ...(signal ? { signal } : {}),
          resourcePath: directory,
        },
      );
      const info = await stat(outputPath);
      if (!info.isFile() || info.size < 1 || info.size > MAX_THUMBNAIL_BYTES)
        throw new MediaThumbnailError('THUMBNAIL_UNAVAILABLE');
      const result: MediaThumbnailResult = {
        bytes: await readFile(outputPath),
        mediaType: 'image/jpeg',
        etag: `"${media.artifact.sha256}-${width}x${height}-${seek ?? 'image'}"`,
        width,
        height,
      };
      this.cache.set(cacheKey, result);
      while (this.cache.size > 128) {
        const oldest = this.cache.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
      return result;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export class MediaThumbnailError extends Error {
  constructor(readonly code: 'MEDIA_NOT_FOUND' | 'THUMBNAIL_UNAVAILABLE') {
    super(code);
  }
}
