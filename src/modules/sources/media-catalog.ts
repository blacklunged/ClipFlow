import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import type { AcceptedObject } from './accepted-object.js';
import type { ArtifactWithLink, MediaRole } from './work-artifacts.js';

export type MediaCatalogKind = 'source' | 'material';
export type MaterialRole =
  'background' | 'banner' | 'midroll' | 'audio' | 'other';

export interface MediaChromaKeyInput {
  artifact: AcceptedObject;
  link: ArtifactWithLink['link'];
}

export interface MediaCatalogEntry {
  thumbnailUrl: string;
  artifact: {
    id: string;
    sha256: string;
    sizeBytes: number;
    kind: string | null;
    mediaType: string | null;
  };
  link: Pick<
    ArtifactWithLink['link'],
    'id' | 'workId' | 'artifactId' | 'role' | 'filename' | 'createdAt'
  >;
  removalPending: boolean;
  catalogKind: MediaCatalogKind;
  materialRole: MaterialRole | null;
  tags: string[];
  durationMs: number | null;
  width: number | null;
  height: number | null;
  chromaKeyColor: string | null;
}

export interface MediaCatalogQuery {
  actorId: string;
  kind?: MediaCatalogKind;
  query?: string;
  role?: MaterialRole;
  tag?: string;
  sort?: 'recent' | 'oldest';
}

export interface LinkMediaInput {
  actorId: string;
  workId: string;
  artifactId: string;
  role?: MediaRole;
  filename?: string;
  catalogKind?: MediaCatalogKind;
  materialRole?: MaterialRole;
}

interface CatalogRow {
  id: string;
  workId: string;
  artifactId: string;
  role: MediaRole;
  origin: ArtifactWithLink['link']['origin'];
  originRef: string | null;
  filename: string;
  actorId: string;
  metadata: Record<string, unknown>;
  createdAt: Date | string;
  storageKey: string;
  backend: 'local' | 's3';
  versionId: string | null;
  etag: string | null;
  sizeBytes: number | string;
  sha256: string;
  artifactKind: string;
  mediaType: string;
  catalogKind: MediaCatalogKind;
  materialRole: MaterialRole | null;
  tags: string[];
  removalPending: boolean;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}

function fromRow(row: CatalogRow): MediaCatalogEntry {
  const createdAt =
    row.createdAt instanceof Date
      ? row.createdAt.toISOString()
      : new Date(row.createdAt).toISOString();
  const sizeBytes = Number(row.sizeBytes);
  if (!Number.isSafeInteger(sizeBytes))
    throw new RangeError('artifact size exceeds safe integer');
  const keyColor = row.metadata.chromaKeyColor;
  return {
    thumbnailUrl: `/api/v1/media/${encodeURIComponent(row.artifactId)}/thumbnail`,
    catalogKind: row.catalogKind,
    removalPending: row.removalPending,
    materialRole: row.materialRole,
    tags: row.tags ?? [],
    durationMs: row.durationMs,
    width: row.width,
    height: row.height,
    chromaKeyColor:
      typeof keyColor === 'string' && /^#[0-9a-f]{6}$/i.test(keyColor)
        ? keyColor
        : null,
    artifact: {
      id: row.artifactId,
      sizeBytes,
      sha256: row.sha256,
      kind: row.artifactKind ?? null,
      mediaType: row.mediaType,
    },
    link: {
      id: row.id,
      workId: row.workId,
      artifactId: row.artifactId,
      role: row.role,
      filename: row.filename,
      createdAt,
    },
  };
}

const catalogKind = (sql: Sql) => sql`
  case when wa.role = 'video' and wa.metadata->>'catalogKind' is distinct from 'material'
       then 'source' else 'material' end`;
const catalogMaterialRole = (sql: Sql) => sql`
  coalesce(wa.metadata->>'materialRole', case when wa.role = 'audio' then 'audio' end)`;

const selectCatalog = (sql: Sql) => sql`
  select distinct on (a.id)
    wa.id, wa.work_id as "workId", wa.artifact_id as "artifactId",
    wa.role, wa.origin, wa.origin_ref as "originRef", wa.filename,
    wa.actor_id as "actorId", wa.metadata, wa.created_at as "createdAt",
    a.storage_key as "storageKey", a.storage_backend as backend,
    a.storage_version as "versionId", a.storage_etag as etag,
    a.size_bytes as "sizeBytes", a.sha256, a.kind as "artifactKind",
    a.media_type as "mediaType",
    ${catalogKind(sql)} as "catalogKind",
    ${catalogMaterialRole(sql)} as "materialRole",
    exists(select 1 from catalog_media_removals m where m.artifact_id = a.id and m.status = 'pending') as "removalPending",
    case when coalesce(wa.metadata->>'durationMs', wa.metadata #>> '{probe,durationMs}') ~ '^[0-9]+$'
      then coalesce(wa.metadata->>'durationMs', wa.metadata #>> '{probe,durationMs}')::integer end as "durationMs",
    case when coalesce(wa.metadata->>'width', wa.metadata #>> '{probe,streams,0,width}') ~ '^[0-9]+$'
      then coalesce(wa.metadata->>'width', wa.metadata #>> '{probe,streams,0,width}')::integer end as width,
    case when coalesce(wa.metadata->>'height', wa.metadata #>> '{probe,streams,0,height}') ~ '^[0-9]+$'
      then coalesce(wa.metadata->>'height', wa.metadata #>> '{probe,streams,0,height}')::integer end as height,
    coalesce(array_agg(distinct t.value) filter (where t.value is not null), '{}') as tags
  from work_artifacts wa
  join works w on w.id = wa.work_id
  join artifacts a on a.id = wa.artifact_id
  left join artifact_tags t on t.work_id = wa.work_id and t.artifact_id = a.id
`;

export class MediaCatalogService {
  constructor(
    private readonly sql: Sql,
    private readonly chromaKey?: {
      detect(
        media: MediaChromaKeyInput,
        signal: AbortSignal,
      ): Promise<string | null>;
    },
  ) {}

  async detectChromaKey(
    actorId: string,
    artifactId: string,
    retry = false,
  ): Promise<void> {
    if (!this.chromaKey) return;
    const media = await this.getStoredMedia(actorId, artifactId);
    const role = media?.link.metadata.materialRole;
    if (
      !media ||
      (role !== 'banner' && role !== 'midroll') ||
      (media.link.role !== 'image' && media.link.role !== 'video') ||
      (!retry && Object.hasOwn(media.link.metadata, 'chromaKeyColor'))
    )
      return;
    const color = await this.chromaKey
      .detect(media, AbortSignal.timeout(8000))
      .catch(() => undefined);
    if (color === undefined) return;
    await this.sql`
      UPDATE work_artifacts wa
      SET metadata = wa.metadata || jsonb_build_object('chromaKeyColor', ${color}::text)
      FROM works w
      WHERE wa.work_id = w.id AND w.owner_id = ${actorId}
        AND wa.artifact_id = ${artifactId}
        AND NOT EXISTS (
          SELECT 1 FROM final_artifact_removals m WHERE m.artifact_id = wa.artifact_id
        )`;
  }

  async list(input: MediaCatalogQuery): Promise<MediaCatalogEntry[]> {
    const query = input.query?.trim() || null;
    const tag = input.tag?.trim() || null;
    const rows = await this.sql<CatalogRow[]>`
      ${selectCatalog(this.sql)}
      where w.owner_id = ${input.actorId}
        and wa.role in ('video', 'image', 'audio') and a.validation_status = 'accepted'
        and not exists (select 1 from final_artifact_removals m where m.artifact_id = a.id and m.status = 'deleted')
        and (${input.kind ?? null}::text is null or ${catalogKind(this.sql)} = ${input.kind ?? null})
        and (${input.role ?? null}::text is null or ${catalogMaterialRole(this.sql)} = ${input.role ?? null})
        and (${query}::text is null or wa.filename ilike ${query ? `%${query}%` : null})
        and (${tag}::text is null or exists (
          select 1 from artifact_tags at
          where at.work_id = wa.work_id and at.artifact_id = wa.artifact_id
            and at.value ilike ${tag ? `%${tag}%` : null}
        ))
      group by a.id, wa.id
      order by a.id, wa.created_at desc, wa.id desc
    `;
    const sorted = rows.map(fromRow);
    sorted.sort((a, b) => {
      const byDate = a.link.createdAt.localeCompare(b.link.createdAt);
      return input.sort === 'oldest' ? byDate : -byDate;
    });
    return sorted;
  }

  async get(
    actorId: string,
    artifactId: string,
  ): Promise<MediaCatalogEntry | null> {
    const rows = await this.sql<CatalogRow[]>`
      ${selectCatalog(this.sql)}
      where w.owner_id = ${actorId} and a.id = ${artifactId}
        and wa.role in ('video', 'image', 'audio') and a.validation_status = 'accepted'
        and not exists (select 1 from final_artifact_removals m where m.artifact_id = a.id and m.status = 'deleted')
      group by a.id, wa.id
      order by a.id, wa.created_at desc, wa.id desc
      limit 1
    `;
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async getStoredMedia(
    actorId: string,
    artifactId: string,
  ): Promise<{
    artifact: AcceptedObject;
    link: ArtifactWithLink['link'];
  } | null> {
    const rows = await this.sql<
      {
        id: string;
        workId: string;
        artifactId: string;
        role: MediaRole;
        origin: ArtifactWithLink['link']['origin'];
        originRef: string | null;
        filename: string;
        actorId: string;
        metadata: Record<string, unknown>;
        createdAt: Date | string;
        storageKey: string;
        backend: 'local' | 's3';
        versionId: string | null;
        etag: string | null;
        sizeBytes: number;
        sha256: string;
        kind: string;
        mediaType: string;
      }[]
    >`
      select wa.id, wa.work_id as "workId", wa.artifact_id as "artifactId",
        wa.role, wa.origin, wa.origin_ref as "originRef", wa.filename,
        wa.actor_id as "actorId", wa.metadata, wa.created_at as "createdAt",
        a.storage_key as "storageKey", a.storage_backend as backend,
        a.storage_version as "versionId", a.storage_etag as etag,
        a.size_bytes as "sizeBytes", a.sha256, a.kind, a.media_type as "mediaType"
      from work_artifacts wa
      join works w on w.id = wa.work_id
      join artifacts a on a.id = wa.artifact_id
      where wa.artifact_id = ${artifactId} and w.owner_id = ${actorId}
        and a.validation_status = 'accepted'
        and not exists (select 1 from final_artifact_removals m where m.artifact_id = a.id)
      order by wa.created_at desc, wa.id desc limit 1
    `;
    const row = rows[0];
    if (!row) return null;
    const createdAt =
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : new Date(row.createdAt).toISOString();
    return {
      artifact: {
        id: row.artifactId,
        storageKey: row.storageKey,
        backend: row.backend,
        versionId: row.versionId,
        etag: row.etag,
        sizeBytes: Number(row.sizeBytes),
        sha256: row.sha256,
        kind: row.kind,
        mediaType: row.mediaType,
      },
      link: {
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
      },
    };
  }

  async linkToWork(input: LinkMediaInput): Promise<ArtifactWithLink> {
    return this.sql.begin(async (tx) => {
      const source = await tx<
        {
          id: string;
          filename: string;
          role: MediaRole;
          origin: ArtifactWithLink['link']['origin'];
          originRef: string | null;
          metadata: Record<string, unknown>;
          storageKey: string;
          backend: 'local' | 's3';
          versionId: string | null;
          etag: string | null;
          sizeBytes: number;
          sha256: string;
          kind: string;
          mediaType: string;
        }[]
      >`
      select wa.id, wa.filename, wa.role, wa.origin, wa.origin_ref as "originRef",
        wa.metadata, a.storage_key as "storageKey", a.storage_backend as backend,
        a.storage_version as "versionId", a.storage_etag as etag,
        a.size_bytes as "sizeBytes", a.sha256, a.kind, a.media_type as "mediaType"
      from work_artifacts wa join works w on w.id = wa.work_id
      join artifacts a on a.id = wa.artifact_id
      where wa.artifact_id = ${input.artifactId} and w.owner_id = ${input.actorId}
        and a.validation_status = 'accepted'
        and not exists (select 1 from final_artifact_removals m where m.artifact_id = a.id)
      order by wa.created_at desc, wa.id desc limit 1 for key share of a
    `;
      if (!source[0]) throw new MediaCatalogError('MEDIA_NOT_FOUND');
      const [target] = await tx<{ id: string }[]>`
      select id from works where id = ${input.workId} and owner_id = ${input.actorId}
    `;
      if (!target) throw new MediaCatalogError('WORK_NOT_FOUND');
      const role = input.role ?? source[0].role;
      if (
        role !== source[0].role &&
        (role === 'clip' || !source[0].mediaType.startsWith(`${role}/`))
      )
        throw new MediaCatalogError('INVALID_MEDIA_ROLE');
      await tx`select pg_advisory_xact_lock(hashtextextended(
      ${JSON.stringify([input.workId, input.artifactId, role])}, 0
    ))`;
      const [existing] = await tx<
        {
          id: string;
          workId: string;
          actorId: string;
          createdAt: Date | string;
          origin: ArtifactWithLink['link']['origin'];
          originRef: string | null;
          metadata: Record<string, unknown>;
          filename: string;
        }[]
      >`
      select id, work_id as "workId", actor_id as "actorId", created_at as "createdAt",
        origin, origin_ref as "originRef", metadata, filename
      from work_artifacts where work_id = ${input.workId} and artifact_id = ${input.artifactId} and role = ${role}
      order by created_at desc limit 1
    `;
      const id = existing?.id ?? randomUUID();
      const metadata = {
        ...(existing?.metadata ?? source[0].metadata),
        ...(input.catalogKind ? { catalogKind: input.catalogKind } : {}),
        ...(input.materialRole ? { materialRole: input.materialRole } : {}),
      };
      if (!existing) {
        await tx`
        insert into work_artifacts (id, work_id, artifact_id, role, origin, origin_ref,
          filename, actor_id, metadata)
        values (${id}, ${input.workId}, ${input.artifactId}, ${role}, 'upload', null,
          ${input.filename ?? source[0].filename}, ${input.actorId}, ${tx.json(metadata)})
      `;
      } else if (input.catalogKind || input.materialRole) {
        await tx`
        update work_artifacts set metadata = ${tx.json(metadata)}
        where id = ${id} and work_id = ${input.workId}
      `;
      }
      return {
        artifact: {
          id: input.artifactId,
          storageKey: source[0].storageKey,
          backend: source[0].backend,
          versionId: source[0].versionId,
          etag: source[0].etag,
          sizeBytes: Number(source[0].sizeBytes),
          sha256: source[0].sha256,
          kind: source[0].kind,
          mediaType: source[0].mediaType,
        },
        link: {
          id,
          workId: input.workId,
          artifactId: input.artifactId,
          role,
          origin: existing?.origin ?? 'upload',
          originRef: existing?.originRef ?? null,
          filename: existing?.filename ?? input.filename ?? source[0].filename,
          actorId: input.actorId,
          metadata,
          createdAt: existing
            ? existing.createdAt instanceof Date
              ? existing.createdAt.toISOString()
              : new Date(existing.createdAt).toISOString()
            : new Date().toISOString(),
        },
      };
    });
  }
}

export class MediaCatalogError extends Error {
  constructor(
    readonly code: 'MEDIA_NOT_FOUND' | 'WORK_NOT_FOUND' | 'INVALID_MEDIA_ROLE',
  ) {
    super(code);
  }
}
