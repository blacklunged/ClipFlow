import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, rm, stat, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { stageObject, StageError } from './stage-object.js';
import type { AcceptedMedia, MediaIntake } from './media-intake.js';
import type { MediaRole, WorkArtifactRepository } from './work-artifacts.js';

export type UploadRole = Exclude<MediaRole, 'clip'>;

export interface UploadChunkRecord {
  index: number;
  offsetBytes: number;
  sizeBytes: number;
  sha256: string;
}

export interface UploadSessionRecord {
  id: string;
  workId: string;
  actorId: string;
  filename: string;
  role: UploadRole;
  sizeBytes: number;
  chunkSizeBytes: number;
  status: 'uploading' | 'completed';
  artifactId: string | null;
  chunks: UploadChunkRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface UploadSessionRepository {
  create(session: UploadSessionRecord): Promise<void>;
  getForActor(
    id: string,
    actorId: string,
  ): Promise<UploadSessionRecord | undefined>;
  addChunk(
    sessionId: string,
    chunk: UploadChunkRecord,
  ): Promise<{ chunk: UploadChunkRecord; duplicate: boolean }>;
  markCompleted(
    sessionId: string,
    artifactId: string,
  ): Promise<UploadSessionRecord>;
}

export interface UploadWorkAccess {
  hasWork(workId: string, actorId: string): Promise<boolean>;
}

export interface UploadSessionView {
  id: string;
  workId: string;
  direction: 'upload';
  filename: string;
  role: UploadRole;
  sizeBytes: number;
  chunkSizeBytes: number;
  totalChunks: number;
  receivedBytes: number;
  missingChunks: number[];
  status: 'uploading' | 'completed';
  artifactId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type UploadErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_FILENAME'
  | 'INVALID_ROLE'
  | 'INVALID_SIZE'
  | 'LIMIT_EXCEEDED'
  | 'INVALID_CHUNK'
  | 'CHUNK_SIZE_MISMATCH'
  | 'INCOMPLETE'
  | 'CONFLICT'
  | 'ALREADY_COMPLETED';

export class UploadError extends Error {
  constructor(
    readonly code: UploadErrorCode,
    message: string = code,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface ChunkedUploadOptions {
  maxUploadBytes: number;
  chunkSizeBytes: number;
  now?: () => Date;
}

const uploadRoles: readonly UploadRole[] = ['video', 'audio', 'image'];

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function safeFilename(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  const name = basename(normalized).trim();
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.length > 255 ||
    hasControlCharacters(name)
  )
    throw new UploadError('INVALID_FILENAME');
  return name;
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`${label} must be a positive safe integer`);
}

function chunkPath(directory: string, index: number): string {
  return join(directory, `chunk-${String(index).padStart(6, '0')}.part`);
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function removeIfPresent(path: string): Promise<void> {
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

function totalChunks(sizeBytes: number, chunkSizeBytes: number): number {
  return Math.ceil(sizeBytes / chunkSizeBytes);
}

function missingChunks(
  session: UploadSessionRecord,
  count = totalChunks(session.sizeBytes, session.chunkSizeBytes),
): number[] {
  const have = new Set(session.chunks.map((chunk) => chunk.index));
  const missing: number[] = [];
  for (let index = 0; index < count; index += 1)
    if (!have.has(index)) missing.push(index);
  return missing;
}

export function uploadSessionView(
  session: UploadSessionRecord,
): UploadSessionView {
  const total = totalChunks(session.sizeBytes, session.chunkSizeBytes);
  const completed = session.status === 'completed';
  return {
    id: session.id,
    workId: session.workId,
    direction: 'upload',
    filename: session.filename,
    role: session.role,
    sizeBytes: session.sizeBytes,
    chunkSizeBytes: session.chunkSizeBytes,
    totalChunks: total,
    receivedBytes: completed
      ? session.sizeBytes
      : session.chunks.reduce((sum, chunk) => sum + chunk.sizeBytes, 0),
    missingChunks: completed ? [] : missingChunks(session, total),
    status: session.status,
    artifactId: session.artifactId,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

/** Persists resumable uploads and assembles a single staged object on completion. */
export class ChunkedUploadService {
  private readonly now: () => Date;

  constructor(
    private readonly repository: UploadSessionRepository,
    private readonly workAccess: UploadWorkAccess,
    private readonly links: WorkArtifactRepository,
    private readonly intake: MediaIntake,
    private readonly stagingDirectory: string,
    private readonly uploadsDirectory: string,
    private readonly options: ChunkedUploadOptions,
  ) {
    assertPositiveSafeInteger(options.maxUploadBytes, 'maxUploadBytes');
    assertPositiveSafeInteger(options.chunkSizeBytes, 'chunkSizeBytes');
    if (options.chunkSizeBytes > options.maxUploadBytes)
      throw new RangeError('chunkSizeBytes exceeds maxUploadBytes');
    if (options.chunkSizeBytes > 2 ** 31 - 1)
      throw new RangeError('chunkSizeBytes exceeds database integer range');
    this.now = options.now ?? (() => new Date());
  }

  async create(input: {
    workId: string;
    actorId: string;
    filename: string;
    role: UploadRole;
    sizeBytes: number;
  }): Promise<UploadSessionView> {
    if (!(await this.workAccess.hasWork(input.workId, input.actorId)))
      throw new UploadError('NOT_FOUND');
    if (!uploadRoles.includes(input.role))
      throw new UploadError('INVALID_ROLE');
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0)
      throw new UploadError('INVALID_SIZE');
    if (input.sizeBytes > this.options.maxUploadBytes)
      throw new UploadError('LIMIT_EXCEEDED', 'upload exceeds size limit');
    const filename = safeFilename(input.filename);
    const timestamp = this.now().toISOString();
    const session: UploadSessionRecord = {
      id: `upload-${randomUUID()}`,
      workId: input.workId,
      actorId: input.actorId,
      filename,
      role: input.role,
      sizeBytes: input.sizeBytes,
      chunkSizeBytes: this.options.chunkSizeBytes,
      status: 'uploading',
      artifactId: null,
      chunks: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const directory = this.sessionDirectory(session.id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await this.repository.create(session);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    return uploadSessionView(session);
  }

  async get(sessionId: string, actorId: string): Promise<UploadSessionView> {
    return uploadSessionView(await this.find(sessionId, actorId));
  }

  async putChunk(
    sessionId: string,
    actorId: string,
    index: number,
    bytes: AsyncIterable<Uint8Array>,
    options: {
      declaredSizeBytes?: number;
      expectedSha256?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<UploadSessionView> {
    const session = await this.find(sessionId, actorId);
    if (session.status === 'completed')
      throw new UploadError('ALREADY_COMPLETED');
    const total = totalChunks(session.sizeBytes, session.chunkSizeBytes);
    if (!Number.isSafeInteger(index) || index < 0 || index >= total)
      throw new UploadError('INVALID_CHUNK');
    const offsetBytes = index * session.chunkSizeBytes;
    const expectedSize = Math.min(
      session.chunkSizeBytes,
      session.sizeBytes - offsetBytes,
    );
    if (
      options.declaredSizeBytes !== undefined &&
      options.declaredSizeBytes > expectedSize
    )
      throw new UploadError('LIMIT_EXCEEDED', 'chunk exceeds declared size');
    if (
      options.declaredSizeBytes !== undefined &&
      options.declaredSizeBytes !== expectedSize
    )
      throw new UploadError('CHUNK_SIZE_MISMATCH');

    const existing = session.chunks.find((chunk) => chunk.index === index);
    if (
      existing &&
      options.expectedSha256 !== undefined &&
      options.expectedSha256 !== existing.sha256
    )
      throw new UploadError('CONFLICT', 'chunk checksum differs');

    const directory = this.sessionDirectory(session.id);
    const tempDirectory = join(directory, 'staging');
    let staged: Awaited<ReturnType<typeof stageObject>>;
    try {
      staged = await stageObject(bytes, tempDirectory, {
        expectedSizeBytes: expectedSize,
        maxSizeBytes: expectedSize,
        expectedSha256: options.expectedSha256,
        signal: options.signal,
      });
    } catch (error) {
      if (error instanceof StageError) {
        if (error.code === 'ABORTED')
          throw new UploadError('CONFLICT', 'chunk upload aborted');
        if (error.code === 'CHECKSUM_MISMATCH')
          throw new UploadError('CONFLICT', 'chunk checksum differs');
        if (error.code === 'SIZE_MISMATCH')
          throw new UploadError(
            'CHUNK_SIZE_MISMATCH',
            `expected ${expectedSize} bytes`,
          );
      }
      throw error;
    }

    const destination = chunkPath(directory, index);
    let createdFile = false;
    try {
      await link(staged.tempPath, destination);
      createdFile = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existingInfo = await stat(destination);
      const existingSha = await hashFile(destination);
      if (
        existingInfo.size !== staged.sizeBytes ||
        existingSha !== staged.sha256
      ) {
        await removeIfPresent(staged.tempPath);
        throw new UploadError('CONFLICT', 'stored chunk differs');
      }
    }

    try {
      const accepted = await this.repository.addChunk(session.id, {
        index,
        offsetBytes,
        sizeBytes: staged.sizeBytes,
        sha256: staged.sha256,
      });
      if (
        accepted.duplicate &&
        (accepted.chunk.sha256 !== staged.sha256 ||
          accepted.chunk.sizeBytes !== staged.sizeBytes)
      ) {
        if (createdFile) await removeIfPresent(destination);
        throw new UploadError('CONFLICT', 'chunk already differs');
      }
      await removeIfPresent(staged.tempPath);
      return uploadSessionView(await this.find(session.id, actorId));
    } catch (error) {
      if (createdFile)
        await removeIfPresent(destination).catch(() => undefined);
      await removeIfPresent(staged.tempPath).catch(() => undefined);
      throw error;
    }
  }

  async complete(
    sessionId: string,
    actorId: string,
    signal?: AbortSignal,
  ): Promise<{ session: UploadSessionView; media: AcceptedMedia }> {
    const session = await this.find(sessionId, actorId);
    const originRef = `upload-session:${session.id}`;
    if (session.status === 'completed' && session.artifactId) {
      const prior = await this.links.findByOrigin(
        session.workId,
        'upload',
        originRef,
      );
      if (!prior)
        throw new UploadError('CONFLICT', 'completed upload link is missing');
      return {
        session: uploadSessionView(session),
        media: { ...prior, reused: true, metadata: prior.link.metadata },
      };
    }

    const missing = missingChunks(session);
    if (missing.length)
      throw new UploadError(
        'INCOMPLETE',
        `missing chunks: ${missing.join(', ')}`,
        { missingChunks: missing },
      );
    const ordered = [...session.chunks].sort((a, b) => a.index - b.index);
    const directory = this.sessionDirectory(session.id);
    for (const chunk of ordered) {
      const info = await stat(chunkPath(directory, chunk.index)).catch(
        () => null,
      );
      if (!info?.isFile() || info.size !== chunk.sizeBytes)
        throw new UploadError('INCOMPLETE', `chunk ${chunk.index} is missing`);
    }

    async function* assembled(): AsyncGenerator<Uint8Array> {
      for (const chunk of ordered)
        for await (const bytes of createReadStream(
          chunkPath(directory, chunk.index),
        ))
          yield bytes;
    }

    const staged = await stageObject(assembled(), this.stagingDirectory, {
      expectedSizeBytes: session.sizeBytes,
      maxSizeBytes: session.sizeBytes,
      signal,
    });
    const media = await this.intake.accept({
      workId: session.workId,
      actorId,
      role: session.role,
      origin: 'upload',
      originRef,
      filename: session.filename,
      staged,
      metadata: { uploadSessionId: session.id },
      signal,
    });
    const completed = await this.repository.markCompleted(
      session.id,
      media.artifact.id,
    );
    await rm(directory, { recursive: true, force: true }).catch(
      () => undefined,
    );
    return { session: uploadSessionView(completed), media };
  }

  private async find(
    sessionId: string,
    actorId: string,
  ): Promise<UploadSessionRecord> {
    const session = await this.repository.getForActor(sessionId, actorId);
    if (!session) throw new UploadError('NOT_FOUND');
    return session;
  }

  private sessionDirectory(sessionId: string): string {
    return join(this.uploadsDirectory, sessionId);
  }
}
