import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import {
  buildRenderBatch,
  type RenderBatch,
  type RenderBatchInput,
} from '../../modules/catalog/render-batch.js';
import {
  CatalogError,
  UnknownProcessingPresetError,
} from '../../modules/catalog/errors.js';
import type { RenderPresetSnapshot } from '../../modules/catalog/render-preset.js';
import { SqlRenderPresetRepository } from './sql-render-preset-repository.js';

type BatchRow = {
  id: string;
  presetFingerprint: string;
  fingerprint: string;
  costLimitMicros: string | null;
  snapshot: unknown;
};

type ItemRow = {
  artifactId: string;
  sha256: string;
  role: RenderBatchInput['role'];
  requestKey: string;
};

function parseBatch(row: BatchRow, items: readonly ItemRow[]): RenderBatch {
  const snapshot = row.snapshot;
  if (
    snapshot === null ||
    typeof snapshot !== 'object' ||
    Array.isArray(snapshot) ||
    (snapshot as { fingerprint?: unknown }).fingerprint !== row.fingerprint
  )
    throw new Error('INVALID_RENDER_BATCH_SNAPSHOT');
  const costLimitMicros =
    row.costLimitMicros === null ? null : BigInt(row.costLimitMicros);
  return Object.freeze({
    id: row.id,
    presetFingerprint: row.presetFingerprint,
    fingerprint: row.fingerprint,
    costLimitMicros,
    items: items.map((item) => Object.freeze({ ...item })),
  });
}

const batchSelect = (sql: Sql | TransactionSql) => sql`
  select id, preset_fingerprint as "presetFingerprint", fingerprint,
         cost_limit_micros::text as "costLimitMicros", snapshot
  from render_batches`;

export interface SavedRenderBatch {
  readonly batch: RenderBatch;
  readonly reused: boolean;
}

export class SqlRenderBatchRepository {
  constructor(private readonly sql: Sql) {}

  async create(input: {
    workId: string;
    actorId: string;
    presetId: string;
    presetVersion: number;
    inputs: readonly RenderBatchInput[];
  }): Promise<SavedRenderBatch> {
    const preset = await new SqlRenderPresetRepository(this.sql).get(
      input.workId,
      input.actorId,
      input.presetId,
      input.presetVersion,
    );
    if (!preset)
      throw new UnknownProcessingPresetError(
        input.presetId,
        input.presetVersion,
      );
    const candidate = buildRenderBatch(
      `batch-${randomUUID()}`,
      preset,
      input.inputs,
    );
    return this.sql.begin(async (tx) =>
      this.saveCandidate(tx, input.workId, input.actorId, preset, candidate),
    );
  }

  async get(
    workId: string,
    actorId: string,
    batchId: string,
  ): Promise<RenderBatch | undefined> {
    const [row] = await this.sql<BatchRow[]>`
      ${batchSelect(this.sql)}
      join works w on w.id = render_batches.work_id
      where render_batches.id = ${batchId}
        and render_batches.work_id = ${workId} and w.owner_id = ${actorId}`;
    if (!row) return undefined;
    const items = await this.sql<ItemRow[]>`
      select artifact_id as "artifactId", sha256, role,
             request_key as "requestKey"
      from render_batch_items
      where batch_id = ${batchId}
      order by request_key`;
    return parseBatch(row, items);
  }

  private async saveCandidate(
    tx: TransactionSql,
    workId: string,
    actorId: string,
    preset: RenderPresetSnapshot,
    candidate: RenderBatch,
  ): Promise<SavedRenderBatch> {
    for (const item of candidate.items) {
      const rows = await tx<{ id: string }[]>`
        select wa.id
        from work_artifacts wa
        join works w on w.id = wa.work_id
        join artifacts a on a.id = wa.artifact_id
        where wa.work_id = ${workId} and wa.artifact_id = ${item.artifactId}
          and w.owner_id = ${actorId} and a.sha256 = ${item.sha256}
        limit 1`;
      if (!rows[0]) throw new CatalogError('CATALOG_INVALID_INPUT', 'inputs');
    }
    const snapshot = {
      presetFingerprint: candidate.presetFingerprint,
      fingerprint: candidate.fingerprint,
      costLimitMicros: candidate.costLimitMicros?.toString() ?? null,
    };
    const inserted = await tx<BatchRow[]>`
      insert into render_batches
        (id, work_id, actor_id, preset_id, preset_version, preset_fingerprint,
         fingerprint, cost_limit_micros, snapshot)
      values
        (${candidate.id}, ${workId}, ${actorId}, ${preset.id},
         ${preset.version}, ${preset.fingerprint}, ${candidate.fingerprint},
         ${candidate.costLimitMicros?.toString() ?? null},
         ${tx.json(snapshot)})
      on conflict (work_id, fingerprint) do nothing
      returning id, preset_fingerprint as "presetFingerprint", fingerprint,
                cost_limit_micros::text as "costLimitMicros", snapshot`;
    if (!inserted[0]) {
      const [existing] = await tx<BatchRow[]>`
        ${batchSelect(tx)}
        where work_id = ${workId} and fingerprint = ${candidate.fingerprint}`;
      if (!existing)
        throw new CatalogError('CATALOG_IDEMPOTENCY_CONFLICT', 'batch');
      const items = await tx<ItemRow[]>`
        select artifact_id as "artifactId", sha256, role,
               request_key as "requestKey"
        from render_batch_items where batch_id = ${existing.id}
        order by request_key`;
      return { batch: parseBatch(existing, items), reused: true };
    }
    for (const item of candidate.items) {
      await tx`
        insert into render_batch_items
          (batch_id, artifact_id, sha256, role, request_key)
        values
          (${candidate.id}, ${item.artifactId}, ${item.sha256}, ${item.role},
           ${item.requestKey})`;
    }
    const items = await tx<ItemRow[]>`
      select artifact_id as "artifactId", sha256, role,
             request_key as "requestKey"
      from render_batch_items where batch_id = ${candidate.id}
      order by request_key`;
    return { batch: parseBatch(inserted[0], items), reused: false };
  }
}
