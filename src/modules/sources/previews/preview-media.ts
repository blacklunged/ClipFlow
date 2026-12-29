import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  PREVIEW_CACHE_DEFAULT_TTL_MS,
  PREVIEW_CACHE_MAX_TTL_MS,
  PREVIEW_CACHE_MIN_TTL_MS,
  type PreviewKind,
  type SourceWindowProfile,
} from '../../../contracts/preview.js';
import type { FrameIndex, IndexedFrame } from './frame-index.js';

export interface PreviewSource {
  readonly id: string;
  readonly sha256: string;
  readonly storageKey: string;
  readonly mediaType: string;
  readonly durationMs: number | null;
  readonly startTimeMs: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasAudio: boolean | null;
}

export interface PreviewWorkAccess {
  hasWork(workId: string, actorId: string): Promise<boolean>;
}

export interface PreviewSourceCatalog {
  findVideo(
    workId: string,
    artifactId: string,
    actorId: string,
  ): Promise<PreviewSource | undefined>;
}

export interface StoredPreviewBlob {
  readonly storageKey?: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface PreviewBlobStorage {
  write(key: string, bytes: Uint8Array): Promise<StoredPreviewBlob>;
  writeFile(key: string, filePath: string): Promise<StoredPreviewBlob>;
  read(key: string): Promise<Buffer>;
  openRange(
    key: string,
    start: number,
    end: number,
    signal?: AbortSignal,
  ): Promise<Readable>;
  remove(key: string): Promise<void>;
}

export interface PreviewCacheRecord {
  readonly id: string;
  readonly workId: string;
  readonly sourceArtifactId: string;
  readonly sourceSha256: string;
  readonly kind: PreviewKind;
  readonly cacheKey: string;
  readonly storageKey: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly offsetMs: number | null;
  readonly durationMs: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly qualityProfile: string | null;
  readonly extractorVersion: string;
  readonly videoBitrateKbps: number | null;
  readonly audioBitrateKbps: number | null;
  readonly hasAudio: boolean | null;
  readonly sha256: string;
  readonly etag: string;
  readonly state: 'ready';
  readonly expiresAt: string | null;
  readonly createdAt: string;
}

export interface PreviewCacheInsertResult {
  readonly record: PreviewCacheRecord;
  readonly inserted: boolean;
  readonly replacedStorageKey?: string | null;
}

export interface PreviewCacheRepository {
  findByCacheKey(cacheKey: string): Promise<PreviewCacheRecord | undefined>;
  findById(id: string): Promise<PreviewCacheRecord | undefined>;
  insertReady(record: PreviewCacheRecord): Promise<PreviewCacheInsertResult>;
}

export function resolvePreviewCacheTtlMs(value: number | undefined): number {
  const ttlMs = value ?? PREVIEW_CACHE_DEFAULT_TTL_MS;
  if (
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < PREVIEW_CACHE_MIN_TTL_MS ||
    ttlMs > PREVIEW_CACHE_MAX_TTL_MS
  )
    throw new RangeError('invalid preview cache TTL');
  return ttlMs;
}

export function isPreviewCacheExpired(
  record: Pick<PreviewCacheRecord, 'expiresAt'>,
  nowMs: number,
): boolean {
  if (record.expiresAt === null) return false;
  const expiresAtMs = Date.parse(record.expiresAt);
  return !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs;
}

export interface PreviewContentResource {
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly etag: string;
  readonly sha256: string;
  openRange(
    start: number,
    end: number,
    signal?: AbortSignal,
  ): Promise<Readable>;
}

export interface TemporaryPreviewFile {
  readonly filePath: string;
  readonly width: number;
  readonly height: number;
  readonly mediaType: string;
  cleanup(): Promise<void>;
}

export interface GeneratedWindowFile extends TemporaryPreviewFile {
  readonly hasAudio: boolean;
  readonly videoBitrateKbps: number | null;
  readonly audioBitrateKbps: number | null;
}

export interface FrameExtractionRequest {
  readonly source: PreviewSource;
  readonly frame: IndexedFrame;
  readonly maxWidth: number;
  readonly maxHeight: number | null;
  readonly signal?: AbortSignal;
}

export interface SourceFrameMedia {
  readonly extractorVersion: string;
  readFrameIndex(
    source: PreviewSource,
    signal?: AbortSignal,
  ): Promise<FrameIndex>;
  extractFrame(request: FrameExtractionRequest): Promise<TemporaryPreviewFile>;
}

export interface SourceWindowGenerationRequest {
  readonly source: PreviewSource;
  readonly startMs: number;
  readonly endMs: number;
  readonly profile: SourceWindowProfile;
  readonly signal?: AbortSignal;
}

export interface SourceWindowMedia {
  readonly generatorVersion: string;
  generate(
    request: SourceWindowGenerationRequest,
  ): Promise<GeneratedWindowFile>;
}

export interface PreviewCacheKeyInput {
  readonly sourceSha256: string;
  readonly extractorVersion: string;
  readonly kind: PreviewKind;
  readonly profile: string | null;
  readonly params: Readonly<Record<string, unknown>>;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort())
      result[key] = canonicalize((value as Record<string, unknown>)[key]);
    return result;
  }
  return value;
}

export function buildPreviewCacheKey(input: PreviewCacheKeyInput): string {
  const payload = {
    sourceSha256: input.sourceSha256,
    extractorVersion: input.extractorVersion,
    kind: input.kind,
    profile: input.profile,
    params: canonicalize(input.params),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function quotedEtag(sha256: string): string {
  return `"${sha256}"`;
}

export function validateSourcePath(source: PreviewSource): void {
  if (
    !source.storageKey ||
    source.storageKey.includes('\0') ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(source.storageKey)
  )
    throw new Error('Preview source must be a local accepted file');
}
