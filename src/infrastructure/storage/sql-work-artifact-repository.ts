import type { Sql } from 'postgres';
import type {
  ArtifactWithLink,
  CreateWorkArtifact,
  MediaOrigin,
  MediaRole,
  WorkArtifact,
  WorkArtifactRepository,
} from '../../modules/sources/work-artifacts.js';
import { DuplicateWorkArtifactError } from '../../modules/sources/work-artifacts.js';

type LinkRow = {
  id: string;
  workId: string;
  artifactId: string;
  role: MediaRole;
  origin: MediaOrigin;
  originRef: string | null;
  filename: string;
  actorId: string;
  metadata: Record<string, unknown>;
  createdAt: Date | string;
  storageKey: string;
  backend: 'local' | 's3';
  versionId: string | null;
  etag: string | null;
  sizeBytes: string | number;
  sha256: string;
  kind: string;
  mediaType: string;
};

function toResult(row: LinkRow): ArtifactWithLink {
  const sizeBytes = Number(row.sizeBytes);
  if (!Number.isSafeInteger(sizeBytes))
    throw new RangeError('artifact size exceeds safe integer');
  const createdAt =
    row.createdAt instanceof Date
      ? row.createdAt.toISOString()
      : new Date(row.createdAt).toISOString();
  const link: WorkArtifact = {
    id: row.id,
    workId: row.workId,
    artifactId: row.artifactId,
    role: row.role,
    origin: row.origin,
    originRef: row.originRef,
    filename: row.filename,
    actorId: row.actorId,
    metadata: row.metadata,
    createdAt,
  };
  return {
    link,
    artifact: {
      id: row.artifactId,
      storageKey: row.storageKey,
      backend: row.backend,
      versionId: row.versionId,
      etag: row.etag,
      sizeBytes,
      sha256: row.sha256,
      kind: row.kind,
      mediaType: row.mediaType,
    },
  };
}

const selectLink = (sql: Sql) => sql`
  select wa.id, wa.work_id as "workId", wa.artifact_id as "artifactId",
         wa.role, wa.origin, wa.origin_ref as "originRef", wa.filename,
         wa.actor_id as "actorId", wa.metadata, wa.created_at as "createdAt",
         a.storage_key as "storageKey", a.storage_backend as "backend",
         a.storage_version as "versionId", a.storage_etag as "etag",
         a.size_bytes as "sizeBytes",
         a.sha256, a.kind, a.media_type as "mediaType"
  from work_artifacts wa
  join artifacts a on a.id = wa.artifact_id
    and not exists (
      select 1 from clip_version_media_removals m
      where m.artifact_id = a.id and m.status in ('pending', 'deleted')
    )
`;

export class SqlWorkArtifactRepository implements WorkArtifactRepository {
  constructor(private readonly sql: Sql) {}

  async findByOrigin(
    workId: string,
    origin: MediaOrigin,
    originRef: string,
  ): Promise<ArtifactWithLink | undefined> {
    const rows = await this.sql<LinkRow[]>`
      ${selectLink(this.sql)}
      where wa.work_id = ${workId} and wa.origin = ${origin}
        and wa.origin_ref = ${originRef}
    `;
    return rows[0] ? toResult(rows[0]) : undefined;
  }

  async create(input: CreateWorkArtifact): Promise<ArtifactWithLink> {
    try {
      await this.sql`
        insert into work_artifacts
          (id, work_id, artifact_id, role, origin, origin_ref, filename,
           actor_id, metadata)
        values
          (${input.id}, ${input.workId}, ${input.artifactId}, ${input.role},
           ${input.origin}, ${input.originRef}, ${input.filename},
           ${input.actorId}, ${this.sql.json(input.metadata)})
      `;
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        throw new DuplicateWorkArtifactError();
      throw error;
    }
    const rows = await this.sql<LinkRow[]>`
      ${selectLink(this.sql)}
      where wa.id = ${input.id}
    `;
    if (!rows[0]) throw new Error('WORK_ARTIFACT_NOT_FOUND');
    return toResult(rows[0]);
  }

  async list(workId: string, actorId: string): Promise<ArtifactWithLink[]> {
    const rows = await this.sql<LinkRow[]>`
      ${selectLink(this.sql)}
      join works w on w.id = wa.work_id
      where wa.work_id = ${workId} and w.owner_id = ${actorId}
      order by wa.created_at, wa.id
    `;
    return rows.map(toResult);
  }

  async get(
    workId: string,
    linkId: string,
    actorId: string,
  ): Promise<ArtifactWithLink | undefined> {
    const rows = await this.sql<LinkRow[]>`
      ${selectLink(this.sql)}
      join works w on w.id = wa.work_id
      where wa.work_id = ${workId} and wa.id = ${linkId}
        and w.owner_id = ${actorId}
    `;
    return rows[0] ? toResult(rows[0]) : undefined;
  }

  async findByArtifact(
    artifactId: string,
    actorId: string,
  ): Promise<ArtifactWithLink | undefined> {
    const rows = await this.sql<LinkRow[]>`
      ${selectLink(this.sql)}
      join works w on w.id = wa.work_id
      where wa.artifact_id = ${artifactId} and w.owner_id = ${actorId}
      order by wa.created_at desc, wa.id desc
      limit 1
    `;
    return rows[0] ? toResult(rows[0]) : undefined;
  }
}
