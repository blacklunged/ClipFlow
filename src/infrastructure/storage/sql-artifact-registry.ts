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
    const rows = await this.sql<
      { id: string; storageKey: string; sizeBytes: string; sha256: string }[]
    >`
      select id, storage_key as "storageKey", size_bytes as "sizeBytes", sha256
      from artifacts where id = ${id} and validation_status = 'accepted'
    `;
    const row = rows[0];
    if (!row) return undefined;
    const sizeBytes = Number(row.sizeBytes);
    if (!Number.isSafeInteger(sizeBytes))
      throw new RangeError('artifact size exceeds safe integer');
    return { ...row, sizeBytes };
  }

  async insert(value: AcceptedObject): Promise<void> {
    await this.sql`
      insert into artifacts
        (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
      values
        (${value.id}, ${this.kind}, 1, ${value.storageKey}, ${value.sha256}, ${value.sizeBytes}, ${this.mediaType}, 'accepted')
    `;
  }
}
