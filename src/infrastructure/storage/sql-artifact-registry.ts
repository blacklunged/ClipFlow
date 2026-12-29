import type { Sql } from 'postgres';
import type {
  AcceptedObject,
  ArtifactRegistry,
} from '../../modules/sources/accepted-object.js';

/** Persists accepted object identities in the A01 artifacts table. */
export class SqlArtifactRegistry implements ArtifactRegistry {
  constructor(
    private readonly sql: Sql,
    private readonly kind: string,
    private readonly mediaType: string,
  ) {}

  async get(id: string): Promise<AcceptedObject | undefined> {
    return this.lookup(id, false);
  }

  async getPendingRemoval(id: string): Promise<AcceptedObject | undefined> {
    return this.lookup(id, true);
  }

  private async lookup(
    id: string,
    pendingRemoval: boolean,
  ): Promise<AcceptedObject | undefined> {
    const rows = await this.sql<
      {
        id: string;
        storageKey: string;
        backend: 'local' | 's3';
        versionId: string | null;
        etag: string | null;
        sizeBytes: string;
        sha256: string;
        kind: string;
        mediaType: string;
      }[]
    >`
      select id, storage_key as "storageKey", storage_backend as "backend",
             storage_version as "versionId", storage_etag as "etag",
             size_bytes as "sizeBytes", sha256, kind, media_type as "mediaType"
      from artifacts a where id = ${id} and validation_status = 'accepted'
        and (
          (${pendingRemoval} and exists (
            select 1 from clip_version_media_removals m
            where m.artifact_id = a.id and m.sha256 = a.sha256 and m.status = 'pending'
          ))
          or (not ${pendingRemoval} and not exists (
            select 1 from clip_version_media_removals m
            where m.artifact_id = a.id and m.status in ('pending', 'deleted')
          ))
        )
    `;
    const row = rows[0];
    if (!row) return undefined;
    const sizeBytes = Number(row.sizeBytes);
    if (!Number.isSafeInteger(sizeBytes))
      throw new RangeError('artifact size exceeds safe integer');
    return { ...row, sizeBytes };
  }

  async findByContent(
    sha256: string,
    sizeBytes: number,
  ): Promise<AcceptedObject | undefined> {
    const rows = await this.sql<
      {
        id: string;
        storageKey: string;
        backend: 'local' | 's3';
        versionId: string | null;
        etag: string | null;
        sizeBytes: string;
        sha256: string;
        kind: string;
        mediaType: string;
      }[]
    >`
      select id, storage_key as "storageKey", storage_backend as "backend",
             storage_version as "versionId", storage_etag as "etag",
             size_bytes as "sizeBytes", sha256, kind, media_type as "mediaType"
      from artifacts a
      where sha256 = ${sha256} and size_bytes = ${sizeBytes}
        and validation_status = 'accepted'
        and not exists (
          select 1 from clip_version_media_removals m
          where m.artifact_id = a.id and m.status in ('pending', 'deleted')
        )
      order by created_at, id
      limit 1
    `;
    const row = rows[0];
    if (!row) return undefined;
    const storedSize = Number(row.sizeBytes);
    if (!Number.isSafeInteger(storedSize))
      throw new RangeError('artifact size exceeds safe integer');
    return { ...row, sizeBytes: storedSize };
  }

  async insert(value: AcceptedObject): Promise<void> {
    await this.sql`
      insert into artifacts
        (id, kind, schema_version, storage_key, storage_backend, storage_version,
         storage_etag, sha256, size_bytes, media_type, validation_status)
      values
        (${value.id}, ${value.kind ?? this.kind}, 1, ${value.storageKey},
         ${value.backend ?? 'local'}, ${value.versionId ?? null},
         ${value.etag ?? null}, ${value.sha256}, ${value.sizeBytes},
         ${value.mediaType ?? this.mediaType}, 'accepted')
    `;
  }
}
