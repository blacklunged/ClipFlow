import type { Sql } from 'postgres';
import {
  UploadError,
  type UploadChunkRecord,
  type UploadRole,
  type UploadSessionRecord,
  type UploadSessionRepository,
} from '../../modules/sources/chunked-upload.js';

type SessionRow = {
  id: string;
  workId: string;
  actorId: string;
  filename: string;
  role: UploadRole;
  sizeBytes: string | number;
  chunkSizeBytes: number;
  status: 'uploading' | 'completed';
  artifactId: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
};

type ChunkRow = {
  index: number;
  offsetBytes: string | number;
  sizeBytes: number;
  sha256: string;
};

function safeInteger(value: string | number, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed))
    throw new RangeError(`${label} exceeds safe integer`);
  return parsed;
}

function iso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function chunkFromRow(row: ChunkRow): UploadChunkRecord {
  return {
    index: row.index,
    offsetBytes: safeInteger(row.offsetBytes, 'chunk offset'),
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
  };
}

function sessionFromRow(
  row: SessionRow,
  chunks: UploadChunkRecord[],
): UploadSessionRecord {
  return {
    id: row.id,
    workId: row.workId,
    actorId: row.actorId,
    filename: row.filename,
    role: row.role,
    sizeBytes: safeInteger(row.sizeBytes, 'upload size'),
    chunkSizeBytes: row.chunkSizeBytes,
    status: row.status,
    artifactId: row.artifactId,
    chunks,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

const sessionColumns = (sql: Sql) => sql`
  id, work_id as "workId", actor_id as "actorId", filename, role,
  size_bytes as "sizeBytes", chunk_size_bytes as "chunkSizeBytes", status,
  artifact_id as "artifactId", created_at as "createdAt", updated_at as "updatedAt"
`;

export class SqlUploadSessionRepository implements UploadSessionRepository {
  constructor(private readonly sql: Sql) {}

  async create(session: UploadSessionRecord): Promise<void> {
    await this.sql`
      insert into upload_sessions
        (id, work_id, actor_id, filename, role, size_bytes, chunk_size_bytes,
         status, artifact_id, created_at, updated_at)
      values
        (${session.id}, ${session.workId}, ${session.actorId}, ${session.filename},
         ${session.role}, ${session.sizeBytes}, ${session.chunkSizeBytes},
         'uploading', null, ${session.createdAt}, ${session.updatedAt})
    `;
  }

  async getForActor(
    id: string,
    actorId: string,
  ): Promise<UploadSessionRecord | undefined> {
    const rows = await this.sql<SessionRow[]>`
      select ${sessionColumns(this.sql)}
      from upload_sessions
      where id = ${id} and actor_id = ${actorId}
    `;
    const row = rows[0];
    if (!row) return undefined;
    const chunks = await this.sql<ChunkRow[]>`
      select chunk_index as "index", offset_bytes as "offsetBytes",
             size_bytes as "sizeBytes", sha256
      from upload_chunks
      where session_id = ${id}
      order by chunk_index
    `;
    return sessionFromRow(row, chunks.map(chunkFromRow));
  }

  async addChunk(
    sessionId: string,
    chunk: UploadChunkRecord,
  ): Promise<{ chunk: UploadChunkRecord; duplicate: boolean }> {
    const inserted = await this.sql<ChunkRow[]>`
      insert into upload_chunks
        (session_id, chunk_index, offset_bytes, size_bytes, sha256)
      values
        (${sessionId}, ${chunk.index}, ${chunk.offsetBytes}, ${chunk.sizeBytes}, ${chunk.sha256})
      on conflict (session_id, chunk_index) do nothing
      returning chunk_index as "index", offset_bytes as "offsetBytes",
                size_bytes as "sizeBytes", sha256
    `;
    if (inserted[0])
      return { chunk: chunkFromRow(inserted[0]), duplicate: false };
    const existing = await this.sql<ChunkRow[]>`
      select chunk_index as "index", offset_bytes as "offsetBytes",
             size_bytes as "sizeBytes", sha256
      from upload_chunks
      where session_id = ${sessionId} and chunk_index = ${chunk.index}
    `;
    if (!existing[0])
      throw new UploadError('CONFLICT', 'chunk was not persisted');
    return { chunk: chunkFromRow(existing[0]), duplicate: true };
  }

  async markCompleted(
    sessionId: string,
    artifactId: string,
  ): Promise<UploadSessionRecord> {
    await this.sql`
      update upload_sessions
      set status = 'completed', artifact_id = ${artifactId}, updated_at = now()
      where id = ${sessionId}
        and (status = 'uploading' or (status = 'completed' and artifact_id = ${artifactId}))
    `;
    const rows = await this.sql<SessionRow[]>`
      select ${sessionColumns(this.sql)}
      from upload_sessions
      where id = ${sessionId}
    `;
    if (!rows[0]) throw new UploadError('NOT_FOUND');
    if (rows[0].status !== 'completed' || rows[0].artifactId !== artifactId)
      throw new UploadError(
        'CONFLICT',
        'upload was completed with another artifact',
      );
    return sessionFromRow(rows[0], []);
  }
}
