import { createHash, type Hash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  type FileHandle,
  mkdir,
  open,
  stat,
  statfs,
  unlink,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  ifRangeForVersion,
  type RemoteHttpRequest,
  type RemoteHttpResponse,
  type RemoteImportCheckpoint,
  RemoteSourceError,
} from './remote-source.js';
import type { StagedObject } from './stage-object.js';

export interface ResumableStageOptions {
  readonly checkpoint?: RemoteImportCheckpoint | null;
  readonly bytesConsumed?: number;
  readonly maxBytes: number;
  readonly deadlineAt?: Date;
  readonly idleTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onCheckpoint: (checkpoint: RemoteImportCheckpoint) => Promise<void>;
}

export type ResumableRemoteOpen = (
  request: Omit<RemoteHttpRequest, 'url'>,
) => Promise<RemoteHttpResponse>;

export interface ResumableStagedObject extends StagedObject {
  readonly bytesConsumed: number;
  readonly totalBytes: number | null;
  readonly versionIdentity: string | null;
}

export interface ResumableObjectStagerOptions {
  readonly minFreeDiskBytes?: number;
  readonly freeBytes?: (path: string) => Promise<number>;
}

interface StageState {
  stagingKey: string;
  bytesCommitted: number;
  totalBytes: number | null;
  versionIdentity: string | null;
  sha256: string;
  hash: Hash;
  file: FileHandle | null;
}

const stagingKeyPattern = /^[A-Za-z0-9._-]{1,128}$/;
const emptySha256 = createHash('sha256').digest('hex');

function looksLikeHtml(value: Uint8Array): boolean {
  const text = Buffer.from(value)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (!text.startsWith('<')) return false;
  return /<!doctype\s+html\b|<html\b|<head\b|<body\b|<script\b|<title\b/.test(
    text.slice(0, 512),
  );
}

function digest(hash: Hash): string {
  return hash.copy().digest('hex');
}

function mapStatus(statusCode: number): RemoteSourceError | null {
  if (statusCode >= 200 && statusCode < 300) return null;
  if (statusCode === 401 || statusCode === 403 || statusCode === 410)
    return new RemoteSourceError('SOURCE_URL_EXPIRED', { retryable: false });
  if (statusCode === 404)
    return new RemoteSourceError('SOURCE_NOT_FOUND', { retryable: false });
  if (
    statusCode === 408 ||
    statusCode === 425 ||
    statusCode === 429 ||
    statusCode >= 500
  )
    return new RemoteSourceError('SOURCE_UPSTREAM_UNAVAILABLE');
  return new RemoteSourceError('SOURCE_UPSTREAM_REJECTED', {
    retryable: false,
  });
}

async function writeAll(
  file: FileHandle,
  chunk: Uint8Array,
  position: number,
): Promise<void> {
  let written = 0;
  while (written < chunk.byteLength) {
    const result = await file.write(
      chunk,
      written,
      chunk.byteLength - written,
      position + written,
    );
    if (result.bytesWritten <= 0) throw new Error('SHORT_FILE_WRITE');
    written += result.bytesWritten;
  }
}

async function closeFile(file: FileHandle | null): Promise<void> {
  if (file) await file.close().catch(() => undefined);
}

async function freeDiskBytes(path: string): Promise<number> {
  const stats = await statfs(path);
  return Number(stats.bavail) * Number(stats.bsize);
}

export class ResumableObjectStager {
  private readonly minFreeDiskBytes: number;
  private readonly measureFreeBytes: (path: string) => Promise<number>;

  constructor(
    private readonly tempDirectory: string,
    private readonly newStagingKey: () => string = () => randomUUID(),
    options: ResumableObjectStagerOptions = {},
  ) {
    const minFreeDiskBytes = options.minFreeDiskBytes ?? 0;
    if (!Number.isSafeInteger(minFreeDiskBytes) || minFreeDiskBytes < 0)
      throw new RangeError(
        'minFreeDiskBytes must be a nonnegative safe integer',
      );
    this.minFreeDiskBytes = minFreeDiskBytes;
    this.measureFreeBytes = options.freeBytes ?? freeDiskBytes;
  }

  pathFor(stagingKey: string): string {
    if (!stagingKeyPattern.test(stagingKey))
      throw new RemoteSourceError('SOURCE_INVALID_REQUEST');
    return join(this.tempDirectory, `${stagingKey}.part`);
  }

  async stage(
    openRemote: ResumableRemoteOpen,
    options: ResumableStageOptions,
  ): Promise<ResumableStagedObject> {
    if (
      !Number.isSafeInteger(options.maxBytes) ||
      options.maxBytes <= 0 ||
      !Number.isSafeInteger(options.bytesConsumed ?? 0) ||
      (options.bytesConsumed ?? 0) < 0
    )
      throw new RangeError('invalid resumable stage limits');
    await mkdir(this.tempDirectory, { recursive: true, mode: 0o700 });
    const ensureDiskReserve = async (neededBytes: number): Promise<void> => {
      if (this.minFreeDiskBytes === 0) return;
      const available = await this.measureFreeBytes(this.tempDirectory);
      if (
        !Number.isFinite(available) ||
        available < this.minFreeDiskBytes + neededBytes
      )
        throw new RemoteSourceError('SOURCE_LIMIT_EXCEEDED', {
          retryable: false,
        });
    };
    await ensureDiskReserve(0);

    let state = await this.recover(options.checkpoint ?? null);
    let bytesConsumed = Math.max(
      options.bytesConsumed ?? 0,
      options.checkpoint?.bytesConsumed ?? 0,
    );
    if (bytesConsumed < state.bytesCommitted)
      bytesConsumed = state.bytesCommitted;

    const checkpoint = async (): Promise<void> => {
      await options.onCheckpoint({
        stagingKey: state.stagingKey,
        bytesCommitted: state.bytesCommitted,
        bytesConsumed,
        totalBytes: state.totalBytes,
        versionIdentity: state.versionIdentity,
        sha256: digest(state.hash),
      });
    };

    const switchToNew = async (): Promise<void> => {
      await closeFile(state.file);
      state.file = null;
      await this.discard(state.stagingKey);
      state = {
        stagingKey: this.newStagingKey(),
        bytesCommitted: 0,
        totalBytes: null,
        versionIdentity: null,
        sha256: emptySha256,
        hash: createHash('sha256'),
        file: null,
      };
      await checkpoint();
    };

    const ensureFile = async (): Promise<FileHandle> => {
      if (state.file) return state.file;
      const path = this.pathFor(state.stagingKey);
      state.file = await open(
        path,
        state.bytesCommitted === 0 ? 'wx' : 'r+',
        0o600,
      );
      return state.file;
    };

    const remainingTime = (): number | null => {
      if (!options.deadlineAt) return null;
      const remaining = options.deadlineAt.getTime() - Date.now();
      if (remaining <= 0) throw new RemoteSourceError('SOURCE_TIMEOUT');
      return remaining;
    };

    const baseRequest = (): Omit<RemoteHttpRequest, 'url' | 'maxBodyBytes'> => {
      const timeoutMs = remainingTime();
      return {
        ...(timeoutMs === null ? {} : { timeoutMs }),
        ...(options.idleTimeoutMs === undefined
          ? {}
          : { idleTimeoutMs: options.idleTimeoutMs }),
        ...(options.signal ? { signal: options.signal } : {}),
      };
    };

    const writeResponse = async (
      response: RemoteHttpResponse,
      offset: number,
      expectedBytes: number | null,
    ): Promise<number> => {
      const file = await ensureFile();
      let written = 0;
      const sniff: Uint8Array[] = [];
      let sniffBytes = 0;
      try {
        for await (const chunk of response.body) {
          if (options.signal?.aborted)
            throw new RemoteSourceError('SOURCE_ABORTED');
          bytesConsumed += chunk.byteLength;
          if (bytesConsumed > options.maxBytes) {
            await checkpoint();
            throw new RemoteSourceError('SOURCE_LIMIT_EXCEEDED', {
              retryable: false,
            });
          }
          if (state.bytesCommitted + chunk.byteLength > options.maxBytes) {
            await checkpoint();
            throw new RemoteSourceError('SOURCE_LIMIT_EXCEEDED', {
              retryable: false,
            });
          }
          if (
            expectedBytes !== null &&
            written + chunk.byteLength > expectedBytes
          ) {
            await checkpoint();
            throw new RemoteSourceError('SOURCE_INCOMPLETE');
          }
          await ensureDiskReserve(chunk.byteLength);

          if (sniffBytes < 512) {
            const preview = chunk.subarray(
              0,
              Math.min(chunk.byteLength, 512 - sniffBytes),
            );
            sniff.push(preview);
            sniffBytes += preview.byteLength;
            if (looksLikeHtml(Buffer.concat(sniff))) {
              await checkpoint();
              throw new RemoteSourceError('SOURCE_RESPONSE_NOT_MEDIA', {
                retryable: false,
              });
            }
          }

          await writeAll(file, chunk, offset + written);
          state.hash.update(chunk);
          written += chunk.byteLength;
          state.bytesCommitted = offset + written;
          state.sha256 = digest(state.hash);
          await file.sync();
          await checkpoint();
        }
      } catch (error) {
        if (error instanceof RemoteSourceError) throw error;
        if (options.signal?.aborted)
          throw new RemoteSourceError('SOURCE_ABORTED');
        throw error;
      }

      if (expectedBytes !== null && written !== expectedBytes)
        throw new RemoteSourceError('SOURCE_INCOMPLETE');
      return written;
    };

    try {
      if (
        state.bytesCommitted > 0 &&
        state.totalBytes !== null &&
        state.bytesCommitted === state.totalBytes &&
        state.versionIdentity !== null
      )
        return this.completed(state, bytesConsumed);
      for (let requestCount = 0; requestCount < 100; requestCount += 1) {
        const ifRange = state.versionIdentity
          ? ifRangeForVersion(state.versionIdentity)
          : null;
        const wantsResume =
          state.bytesCommitted > 0 &&
          state.versionIdentity !== null &&
          ifRange !== null &&
          (state.totalBytes === null ||
            state.bytesCommitted < state.totalBytes);
        if (
          state.bytesCommitted > 0 &&
          state.versionIdentity !== null &&
          ifRange === null
        ) {
          await switchToNew();
          continue;
        }

        const remainingBodyBytes = options.maxBytes - bytesConsumed;
        if (remainingBodyBytes <= 0)
          throw new RemoteSourceError('SOURCE_LIMIT_EXCEEDED', {
            retryable: false,
          });
        const request: Omit<RemoteHttpRequest, 'url'> = {
          ...baseRequest(),
          maxBodyBytes: remainingBodyBytes,
          ...(wantsResume
            ? {
                range: {
                  offsetBytes: state.bytesCommitted,
                  ifRange: ifRange as string,
                },
              }
            : {}),
        };
        const response = await openRemote(request);
        try {
          if (response.statusCode === 416 && wantsResume) {
            response.dispose();
            await switchToNew();
            continue;
          }
          const statusError = mapStatus(response.statusCode);
          if (statusError) throw statusError;

          if (response.statusCode === 200) {
            if (state.bytesCommitted > 0) await switchToNew();
            if (
              response.contentType &&
              /^(?:text\/html|application\/xhtml\+xml)\b/i.test(
                response.contentType.trim(),
              )
            )
              throw new RemoteSourceError('SOURCE_RESPONSE_NOT_MEDIA', {
                retryable: false,
              });
            const total = response.contentLength;
            state.totalBytes = total;
            state.versionIdentity = response.versionIdentity;
            await ensureFile();
            await checkpoint();
            await writeResponse(response, 0, total);
            if (total === null) {
              state.totalBytes = state.bytesCommitted;
              await checkpoint();
            }
            if (total !== null && state.bytesCommitted !== total)
              throw new RemoteSourceError('SOURCE_INCOMPLETE');
            return this.completed(state, bytesConsumed);
          }

          if (response.statusCode === 206) {
            const range = response.contentRange;
            const compatible =
              wantsResume &&
              range !== null &&
              range.start === state.bytesCommitted &&
              range.total !== null &&
              range.end >= range.start &&
              (state.totalBytes === null || state.totalBytes === range.total) &&
              response.versionIdentity !== null &&
              response.versionIdentity === state.versionIdentity;
            if (!compatible) {
              if (wantsResume) {
                response.dispose();
                await switchToNew();
                continue;
              }
              throw new RemoteSourceError('SOURCE_RANGE_CONFLICT', {
                retryable: false,
              });
            }
            if (
              response.contentType &&
              /^(?:text\/html|application\/xhtml\+xml)\b/i.test(
                response.contentType.trim(),
              )
            )
              throw new RemoteSourceError('SOURCE_RESPONSE_NOT_MEDIA', {
                retryable: false,
              });
            state.totalBytes = range.total;
            const expectedBytes = range.end - range.start + 1;
            await writeResponse(response, range.start, expectedBytes);
            if (state.bytesCommitted === range.total)
              return this.completed(state, bytesConsumed);
            continue;
          }

          throw new RemoteSourceError('SOURCE_UPSTREAM_REJECTED', {
            retryable: false,
          });
        } finally {
          response.dispose();
        }
      }
      throw new RemoteSourceError('SOURCE_INCOMPLETE');
    } finally {
      await closeFile(state.file);
    }
  }

  async discard(stagingKey: string): Promise<void> {
    if (!stagingKeyPattern.test(stagingKey))
      throw new RemoteSourceError('SOURCE_INVALID_REQUEST');
    await unlink(this.pathFor(stagingKey)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      },
    );
  }

  private async recover(
    initial: RemoteImportCheckpoint | null,
  ): Promise<StageState> {
    const fresh = (): StageState => ({
      stagingKey: this.newStagingKey(),
      bytesCommitted: 0,
      totalBytes: null,
      versionIdentity: null,
      sha256: emptySha256,
      hash: createHash('sha256'),
      file: null,
    });
    if (
      !initial ||
      !stagingKeyPattern.test(initial.stagingKey) ||
      !Number.isSafeInteger(initial.bytesCommitted) ||
      initial.bytesCommitted < 0 ||
      !/^[a-f0-9]{64}$/.test(initial.sha256) ||
      (initial.totalBytes !== null &&
        (!Number.isSafeInteger(initial.totalBytes) ||
          initial.bytesCommitted > initial.totalBytes)) ||
      (initial.bytesCommitted > 0 && initial.versionIdentity === null)
    )
      return fresh();

    const path = this.pathFor(initial.stagingKey);
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      return fresh();
    }
    if (size < initial.bytesCommitted) return fresh();

    const file = await open(path, 'r+');
    try {
      if (size > initial.bytesCommitted) {
        await file.truncate(initial.bytesCommitted);
        await file.sync();
      }
      const hash = createHash('sha256');
      let readBytes = 0;
      const stream = createReadStream(path, {
        start: 0,
        end: Math.max(0, initial.bytesCommitted - 1),
        autoClose: true,
      });
      if (initial.bytesCommitted === 0) stream.destroy();
      else {
        for await (const chunk of stream) {
          hash.update(chunk as Uint8Array);
          readBytes += (chunk as Uint8Array).byteLength;
        }
      }
      if (
        readBytes !== initial.bytesCommitted ||
        digest(hash) !== initial.sha256
      ) {
        await closeFile(file);
        await this.discard(initial.stagingKey);
        return fresh();
      }
      return {
        stagingKey: initial.stagingKey,
        bytesCommitted: initial.bytesCommitted,
        totalBytes: initial.totalBytes,
        versionIdentity: initial.versionIdentity,
        sha256: initial.sha256,
        hash,
        file,
      };
    } catch {
      await closeFile(file);
      await this.discard(initial.stagingKey);
      return fresh();
    }
  }

  private completed(
    state: StageState,
    bytesConsumed: number,
  ): ResumableStagedObject {
    if (state.totalBytes === null || state.bytesCommitted !== state.totalBytes)
      throw new RemoteSourceError('SOURCE_INCOMPLETE');
    return {
      id: state.stagingKey,
      status: 'staged',
      tempPath: this.pathFor(state.stagingKey),
      sizeBytes: state.bytesCommitted,
      sha256: digest(state.hash),
      bytesConsumed,
      totalBytes: state.totalBytes,
      versionIdentity: state.versionIdentity,
    };
  }
}
