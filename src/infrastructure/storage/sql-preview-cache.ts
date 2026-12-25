import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import type { Sql } from 'postgres';
import type { PreviewKind } from '../../contracts/preview.js';
import type {
  PreviewBlobStorage,
  PreviewCacheInsertResult,
  PreviewCacheRecord,
  PreviewCacheRepository,
  PreviewSource,
  PreviewSourceCatalog,
  StoredPreviewBlob,
} from '../../modules/sources/previews/preview-media.js';

type PreviewRow = {
  id: string;
  workId: string;
  sourceArtifactId: string;
  sourceSha256: string;
  kind: PreviewKind;
  cacheKey: string;
  storageKey: string;
  mediaType: string;
  sizeBytes: string | number;
  offsetMs: number | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  qualityProfile: string | null;
  extractorVersion: string;
  videoBitrateKbps: number | null;
  audioBitrateKbps: number | null;
  hasAudio: boolean | null;
  sha256: string;
  etag: string;
  state: string;
  expiresAt: Date | string | null;
  createdAt: Date | string;
};

function isoDate(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toRecord(row: PreviewRow): PreviewCacheRecord {
  const sizeBytes = Number(row.sizeBytes);
  if (!Number.isSafeInteger(sizeBytes))
    throw new RangeError('preview size exceeds safe integer');
  if (row.state !== 'ready')
    throw new Error(`unexpected preview state: ${row.state}`);
  return {
    id: row.id,
    workId: row.workId,
    sourceArtifactId: row.sourceArtifactId,
    sourceSha256: row.sourceSha256,
    kind: row.kind,
    cacheKey: row.cacheKey,
    storageKey: row.storageKey,
    mediaType: row.mediaType,
    sizeBytes,
    offsetMs: row.offsetMs,
    durationMs: row.durationMs,
    width: row.width,
    height: row.height,
    qualityProfile: row.qualityProfile,
    extractorVersion: row.extractorVersion,
    videoBitrateKbps: row.videoBitrateKbps,
    audioBitrateKbps: row.audioBitrateKbps,
    hasAudio: row.hasAudio,
    sha256: row.sha256,
    etag: row.etag,
    state: 'ready',
    expiresAt: row.expiresAt === null ? null : isoDate(row.expiresAt),
    createdAt: isoDate(row.createdAt),
  };
}

const selectPreview = (sql: Sql) => sql`
  select id, work_id as "workId", source_artifact_id as "sourceArtifactId",
         source_sha256 as "sourceSha256", kind, cache_key as "cacheKey",
         storage_key as "storageKey", media_type as "mediaType",
         size_bytes as "sizeBytes", offset_ms as "offsetMs",
         duration_ms as "durationMs", width, height,
         quality_profile as "qualityProfile",
         extractor_version as "extractorVersion",
         video_bitrate_kbps as "videoBitrateKbps",
         audio_bitrate_kbps as "audioBitrateKbps",
         has_audio as "hasAudio", sha256, etag, state,
         expires_at as "expiresAt", created_at as "createdAt"
  from media_previews
`;

export class SqlPreviewCache implements PreviewCacheRepository {
  constructor(private readonly sql: Sql) {}

  async findByCacheKey(
    cacheKey: string,
  ): Promise<PreviewCacheRecord | undefined> {
    const rows = await this.sql<PreviewRow[]>`
      ${selectPreview(this.sql)}
      where cache_key = ${cacheKey} and state = 'ready'
        and (expires_at is null or expires_at > now())
      limit 1
    `;
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async findById(id: string): Promise<PreviewCacheRecord | undefined> {
    const rows = await this.sql<PreviewRow[]>`
      ${selectPreview(this.sql)}
      where id = ${id} and state = 'ready'
        and (expires_at is null or expires_at > now())
      limit 1
    `;
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async insertReady(
    record: PreviewCacheRecord,
  ): Promise<PreviewCacheInsertResult> {
    const rows = await this.sql<Array<PreviewRow & { inserted: boolean }>>`
      with upserted as (
        insert into media_previews
          (id, work_id, source_artifact_id, source_sha256, kind, cache_key,
           storage_key, media_type, size_bytes, offset_ms, duration_ms, width,
           height, quality_profile, extractor_version, video_bitrate_kbps,
           audio_bitrate_kbps, has_audio, sha256, etag, state, expires_at,
           created_at)
        values
          (${record.id}, ${record.workId}, ${record.sourceArtifactId},
           ${record.sourceSha256}, ${record.kind}, ${record.cacheKey},
           ${record.storageKey}, ${record.mediaType}, ${record.sizeBytes},
           ${record.offsetMs}, ${record.durationMs}, ${record.width},
           ${record.height}, ${record.qualityProfile}, ${record.extractorVersion},
           ${record.videoBitrateKbps}, ${record.audioBitrateKbps},
           ${record.hasAudio}, ${record.sha256}, ${record.etag}, ${record.state},
           ${record.expiresAt}, ${record.createdAt})
        on conflict (cache_key) do update
        set
          id = excluded.id,
          work_id = excluded.work_id,
          source_artifact_id = excluded.source_artifact_id,
          source_sha256 = excluded.source_sha256,
          kind = excluded.kind,
          storage_key = excluded.storage_key,
          media_type = excluded.media_type,
          size_bytes = excluded.size_bytes,
          offset_ms = excluded.offset_ms,
          duration_ms = excluded.duration_ms,
          width = excluded.width,
          height = excluded.height,
          quality_profile = excluded.quality_profile,
          extractor_version = excluded.extractor_version,
          video_bitrate_kbps = excluded.video_bitrate_kbps,
          audio_bitrate_kbps = excluded.audio_bitrate_kbps,
          has_audio = excluded.has_audio,
          sha256 = excluded.sha256,
          etag = excluded.etag,
          state = excluded.state,
          expires_at = excluded.expires_at,
          created_at = excluded.created_at
        where media_previews.expires_at is not null
          and media_previews.expires_at <= now()
        returning id, work_id as "workId",
          source_artifact_id as "sourceArtifactId",
          source_sha256 as "sourceSha256", kind,
          cache_key as "cacheKey", storage_key as "storageKey",
          media_type as "mediaType", size_bytes as "sizeBytes",
          offset_ms as "offsetMs", duration_ms as "durationMs", width, height,
          quality_profile as "qualityProfile",
          extractor_version as "extractorVersion",
          video_bitrate_kbps as "videoBitrateKbps",
          audio_bitrate_kbps as "audioBitrateKbps",
          has_audio as "hasAudio", sha256, etag, state,
          expires_at as "expiresAt", created_at as "createdAt",
          true as inserted
      )
      select * from upserted
      union all
      select id, work_id as "workId", source_artifact_id as "sourceArtifactId",
        source_sha256 as "sourceSha256", kind, cache_key as "cacheKey",
        storage_key as "storageKey", media_type as "mediaType",
        size_bytes as "sizeBytes", offset_ms as "offsetMs",
        duration_ms as "durationMs", width, height,
        quality_profile as "qualityProfile",
        extractor_version as "extractorVersion",
        video_bitrate_kbps as "videoBitrateKbps",
        audio_bitrate_kbps as "audioBitrateKbps", has_audio as "hasAudio",
        sha256, etag, state, expires_at as "expiresAt",
        created_at as "createdAt", false as inserted
      from media_previews
      where cache_key = ${record.cacheKey} and state = 'ready'
        and (expires_at is null or expires_at > now())
        and not exists (select 1 from upserted)
      limit 1
    `;
    const row = rows[0];
    if (!row) throw new Error('PREVIEW_CACHE_INSERT_LOST');
    return { record: toRecord(row), inserted: row.inserted };
  }
}

function resolveStoragePath(rootDirectory: string, key: string): string {
  if (!key || key.startsWith('/') || key.includes('\\') || key.includes('\0'))
    throw new PreviewStorageKeyError();
  const segments = key.split('/');
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === '.' ||
        segment === '..' ||
        !/^[A-Za-z0-9._-]+$/.test(segment),
    )
  )
    throw new PreviewStorageKeyError();
  const root = resolve(rootDirectory);
  const target = resolve(root, ...segments);
  if (target !== root && !target.startsWith(`${root}${sep}`))
    throw new PreviewStorageKeyError();
  return target;
}

export class PreviewStorageKeyError extends Error {
  constructor() {
    super('INVALID_PREVIEW_STORAGE_KEY');
  }
}

type DirectorySync = (directory: string) => Promise<void>;

const UNSUPPORTED_DIRECTORY_SYNC_CODES = new Set([
  'EBADF',
  'EISDIR',
  'EINVAL',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EPERM',
]);

async function syncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(directory, 'r');
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && UNSUPPORTED_DIRECTORY_SYNC_CODES.has(code))
      return;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface FilePreviewBlobStoreOptions {
  readonly syncDirectory?: DirectorySync;
}

export class FilePreviewBlobStore implements PreviewBlobStorage {
  private readonly rootDirectory: string;
  private readonly syncDirectory: DirectorySync;

  constructor(directory: string, options: FilePreviewBlobStoreOptions = {}) {
    this.rootDirectory = resolve(directory);
    this.syncDirectory = options.syncDirectory ?? syncDirectory;
  }

  async write(key: string, bytes: Uint8Array): Promise<StoredPreviewBlob> {
    return this.writeChunks(
      key,
      (async function* () {
        yield bytes;
      })(),
    );
  }

  async writeFile(key: string, filePath: string): Promise<StoredPreviewBlob> {
    return this.writeChunks(key, createReadStream(filePath));
  }

  async read(key: string): Promise<Buffer> {
    return readFile(resolveStoragePath(this.rootDirectory, key));
  }

  async openRange(
    key: string,
    start: number,
    end: number,
    signal?: AbortSignal,
  ): Promise<Readable> {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start
    )
      throw new RangeError('invalid preview byte range');
    const target = resolveStoragePath(this.rootDirectory, key);
    const info = await stat(target);
    if (!info.isFile()) throw new Error('PREVIEW_STORAGE_NOT_A_FILE');
    if (end >= info.size) throw new Error('PREVIEW_STORAGE_RANGE_OUTSIDE_FILE');
    return createReadStream(target, { start, end, signal });
  }

  async remove(key: string): Promise<void> {
    await unlink(resolveStoragePath(this.rootDirectory, key)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      },
    );
  }

  private async writeChunks(
    key: string,
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<StoredPreviewBlob> {
    const target = resolveStoragePath(this.rootDirectory, key);
    const parent = dirname(target);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const temporary = join(parent, `.${basename(target)}.${randomUUID()}.part`);
    const handle = await open(temporary, 'wx', 0o600);
    const hash = createHash('sha256');
    let sizeBytes = 0;
    let linked = false;
    try {
      for await (const chunk of chunks) {
        if (!(chunk instanceof Uint8Array))
          throw new TypeError('preview storage received a non-byte chunk');
        sizeBytes += chunk.byteLength;
        if (!Number.isSafeInteger(sizeBytes))
          throw new RangeError('preview object is too large');
        hash.update(chunk);
        await handle.write(chunk);
      }
      await handle.sync();
      await handle.close();
      await link(temporary, target);
      linked = true;
      await this.syncDirectory(parent);
      await unlink(temporary);
      return { sizeBytes, sha256: hash.digest('hex') };
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
      if (linked) await unlink(target).catch(() => undefined);
      throw error;
    }
  }
}

type SourceRow = {
  id: string;
  sha256: string;
  storageKey: string;
  mediaType: string;
  metadata: unknown;
};

function metadataRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
      )
        return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

function finiteInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value)
    ? value
    : null;
}

function positiveInteger(value: unknown): number | null {
  const parsed = finiteInteger(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

export class SqlPreviewSourceCatalog implements PreviewSourceCatalog {
  constructor(private readonly sql: Sql) {}

  async findVideo(
    workId: string,
    artifactId: string,
    actorId: string,
  ): Promise<PreviewSource | undefined> {
    const rows = await this.sql<SourceRow[]>`
      select a.id, a.sha256, a.storage_key as "storageKey",
             a.media_type as "mediaType", wa.metadata
      from work_artifacts wa
      join artifacts a on a.id = wa.artifact_id
      join works w on w.id = wa.work_id
      where wa.work_id = ${workId} and wa.artifact_id = ${artifactId}
        and wa.role = 'video' and a.validation_status = 'accepted'
        and w.owner_id = ${actorId}
      order by wa.created_at, wa.id
      limit 1
    `;
    const row = rows[0];
    if (!row) return undefined;
    const metadata = metadataRecord(row.metadata);
    const probe = metadataRecord(metadata.probe);
    const rawStreams = Array.isArray(probe.streams) ? probe.streams : null;
    const streams = (rawStreams ?? [])
      .map(metadataRecord)
      .filter((stream) => stream.kind === 'video' || stream.kind === 'audio');
    const video = streams.find(
      (stream) => stream.kind === 'video' && !stream.attachedPicture,
    );
    const hasAudio = rawStreams
      ? streams.some((stream) => stream.kind === 'audio')
      : null;
    return {
      id: row.id,
      sha256: row.sha256,
      storageKey: row.storageKey,
      mediaType: row.mediaType,
      durationMs: finiteInteger(probe.durationMs),
      startTimeMs: finiteInteger(probe.startTimeMs),
      width: positiveInteger(video?.width),
      height: positiveInteger(video?.height),
      hasAudio,
    };
  }
}
