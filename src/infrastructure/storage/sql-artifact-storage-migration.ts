import type { Sql } from 'postgres';
import type { ObjectRef } from '../../contracts/object-storage.js';
import type {
  ArtifactStorageMigrationStore,
  LocalMigrationRecord,
  MigrationAuditRecord,
} from '../../modules/sources/local-object-migration.js';

interface LocalRow {
  id: string;
  storageKey: string;
  mediaType: string | null;
  sizeBytes: string;
  sha256: string;
}

interface MigratedRow {
  artifactId: string;
  fromKey: string;
  toKey: string;
  toVersion: string | null;
  toEtag: string | null;
  sha256: string;
  sizeBytes: string;
}

function safeSize(value: string): number {
  const size = Number(value);
  if (!Number.isSafeInteger(size))
    throw new RangeError('artifact size exceeds safe integer');
  return size;
}

/**
 * SQL backed migration store. Each pointer swap is conditional on the row still
 * being a local accepted artifact, so a repeated or concurrent run updates at
 * most once and records exactly one audit entry per artifact.
 */
export class SqlArtifactStorageMigrationStore
  implements ArtifactStorageMigrationStore
{
  constructor(private readonly sql: Sql) {}

  async listLocal(
    limit: number,
    afterId: string | null,
  ): Promise<LocalMigrationRecord[]> {
    const rows = await this.sql<LocalRow[]>`
      select id, storage_key as "storageKey", media_type as "mediaType",
             size_bytes as "sizeBytes", sha256
      from artifacts
      where validation_status = 'accepted' and storage_backend = 'local'
        and id > coalesce(${afterId}, '')
      order by id
      limit ${limit}
    `;
    return rows.map((row) => ({ ...row, sizeBytes: safeSize(row.sizeBytes) }));
  }

  async markMigrated(
    record: LocalMigrationRecord,
    ref: ObjectRef,
  ): Promise<boolean> {
    const rows = await this.sql<{ artifactId: string }[]>`
      with target as (
        select id, storage_key as from_key, storage_backend as from_backend,
               storage_version as from_version, storage_etag as from_etag
        from artifacts
        where id = ${record.id} and validation_status = 'accepted'
          and storage_backend = 'local' and sha256 = ${record.sha256}
          and size_bytes = ${record.sizeBytes}
        for update
      ),
      updated as (
        update artifacts
        set storage_backend = 's3', storage_key = ${ref.key},
            storage_version = ${ref.versionId}, storage_etag = ${ref.etag}
        from target
        where artifacts.id = target.id
        returning artifacts.id
      )
      insert into artifact_storage_migrations
        (artifact_id, from_backend, from_key, from_version, from_etag,
         to_backend, to_key, to_version, to_etag)
      select target.id, target.from_backend, target.from_key, target.from_version,
             target.from_etag, 's3', ${ref.key}, ${ref.versionId}, ${ref.etag}
      from target join updated on updated.id = target.id
      on conflict (artifact_id) do update set
        from_backend = excluded.from_backend, from_key = excluded.from_key,
        from_version = excluded.from_version, from_etag = excluded.from_etag,
        to_backend = excluded.to_backend, to_key = excluded.to_key,
        to_version = excluded.to_version, to_etag = excluded.to_etag,
        migrated_at = now(), reverted_at = null
      returning artifact_id as "artifactId"
    `;
    return rows.length > 0;
  }

  async listMigrated(
    limit: number,
    afterId: string | null,
  ): Promise<MigrationAuditRecord[]> {
    const rows = await this.sql<MigratedRow[]>`
      select m.artifact_id as "artifactId", m.from_key as "fromKey",
             m.to_key as "toKey", m.to_version as "toVersion",
             m.to_etag as "toEtag", a.sha256, a.size_bytes as "sizeBytes"
      from artifact_storage_migrations m
      join artifacts a on a.id = m.artifact_id
      where m.reverted_at is null and a.storage_backend = 's3'
        and m.artifact_id > coalesce(${afterId}, '')
      order by m.artifact_id
      limit ${limit}
    `;
    return rows.map((row) => ({
      artifactId: row.artifactId,
      fromKey: row.fromKey,
      toRef: {
        id: row.artifactId,
        backend: 's3',
        key: row.toKey,
        versionId: row.toVersion,
        etag: row.toEtag,
        sizeBytes: safeSize(row.sizeBytes),
        sha256: row.sha256,
      },
    }));
  }

  async markReverted(artifactId: string): Promise<boolean> {
    const rows = await this.sql<{ artifactId: string }[]>`
      with target as (
        select artifact_id, from_backend, from_key, from_version, from_etag, to_key
        from artifact_storage_migrations
        where artifact_id = ${artifactId} and reverted_at is null
        for update
      ),
      updated as (
        update artifacts
        set storage_backend = target.from_backend, storage_key = target.from_key,
            storage_version = target.from_version, storage_etag = target.from_etag
        from target
        where artifacts.id = target.artifact_id
          and artifacts.storage_backend = 's3'
          and artifacts.storage_key = target.to_key
        returning artifacts.id
      )
      update artifact_storage_migrations
      set reverted_at = now()
      from updated
      where artifact_storage_migrations.artifact_id = updated.id
      returning artifact_storage_migrations.artifact_id as "artifactId"
    `;
    return rows.length > 0;
  }
}
