import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import {
  CatalogError,
  UnknownProcessingPresetError,
} from '../../modules/catalog/errors.js';
import {
  createRenderPresetSnapshot,
  parseRenderPreset,
  type RenderPreset,
  type RenderPresetSnapshot,
} from '../../modules/catalog/render-preset.js';

type PresetRow = {
  id: string;
  version: number;
  fingerprint: string;
  snapshot: unknown;
};

function parseSnapshot(row: PresetRow): RenderPresetSnapshot {
  const value = row.snapshot;
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('INVALID_RENDER_PRESET_SNAPSHOT');
  const raw = value as Record<string, unknown>;
  const preset = parseRenderPreset(raw.preset);
  const snapshot = createRenderPresetSnapshot(preset);
  if (
    preset.id !== row.id ||
    preset.version !== row.version ||
    snapshot.fingerprint !== row.fingerprint
  )
    throw new Error('INVALID_RENDER_PRESET_SNAPSHOT');
  return snapshot;
}

const presetSelect = (sql: Sql | TransactionSql) => sql`
  select preset_id as id, version, fingerprint, snapshot
  from render_presets`;

export interface SavedRenderPreset {
  readonly snapshot: RenderPresetSnapshot;
  readonly reused: boolean;
}

export class SqlRenderPresetRepository {
  constructor(private readonly sql: Sql) {}

  async createVersion(input: {
    workId: string;
    actorId: string;
    preset: Omit<RenderPreset, 'version'>;
  }): Promise<SavedRenderPreset> {
    const [owner] = await this.sql<{ id: string }[]>`
      select id from works
      where id = ${input.workId} and owner_id = ${input.actorId}`;
    if (!owner) throw new CatalogError('CATALOG_INVALID_INPUT', 'workId');
    const draft = parseRenderPreset({ ...input.preset, version: 1 });
    return this.sql.begin(async (tx) => {
      await tx`
        select pg_advisory_xact_lock(
          hashtextextended(${`render-preset:${input.workId}:${draft.id}`}, 0)
        )`;
      const latestRows = await tx<PresetRow[]>`
        ${presetSelect(tx)}
        where work_id = ${input.workId} and preset_id = ${draft.id}
        order by version desc limit 1`;
      const latest = latestRows[0];
      if (latest) {
        const same = createRenderPresetSnapshot(
          parseRenderPreset({ ...input.preset, version: latest.version }),
        );
        if (same.fingerprint === latest.fingerprint)
          return { snapshot: parseSnapshot(latest), reused: true };
      }
      const version = (latest?.version ?? 0) + 1;
      const snapshot = createRenderPresetSnapshot(
        parseRenderPreset({ ...input.preset, version }),
      );
      await tx`
        insert into render_presets
          (work_id, preset_id, version, actor_id, fingerprint, snapshot)
        values
          (${input.workId}, ${snapshot.id}, ${snapshot.version},
           ${input.actorId}, ${snapshot.fingerprint},
           ${tx.json(snapshot)})`;
      return { snapshot, reused: false };
    });
  }

  async copyVersion(input: {
    workId: string;
    actorId: string;
    sourceId: string;
    sourceVersion: number;
    newId?: string;
  }): Promise<SavedRenderPreset> {
    const source = await this.get(
      input.workId,
      input.actorId,
      input.sourceId,
      input.sourceVersion,
    );
    if (!source)
      throw new UnknownProcessingPresetError(
        input.sourceId,
        input.sourceVersion,
      );
    const newId = input.newId ?? `preset-${randomUUID()}`;
    const { version: _version, ...preset } = source.preset;
    return this.createVersion({
      workId: input.workId,
      actorId: input.actorId,
      preset: { ...preset, id: newId },
    });
  }

  async get(
    workId: string,
    actorId: string,
    presetId: string,
    version: number,
  ): Promise<RenderPresetSnapshot | undefined> {
    const rows = await this.sql<PresetRow[]>`
      ${presetSelect(this.sql)}
      join works w on w.id = render_presets.work_id
      where render_presets.work_id = ${workId}
        and w.owner_id = ${actorId} and preset_id = ${presetId}
        and version = ${version}`;
    return rows[0] ? parseSnapshot(rows[0]) : undefined;
  }

  async latest(
    workId: string,
    actorId: string,
    presetId: string,
  ): Promise<RenderPresetSnapshot | undefined> {
    const rows = await this.sql<PresetRow[]>`
      ${presetSelect(this.sql)}
      join works w on w.id = render_presets.work_id
      where render_presets.work_id = ${workId}
        and w.owner_id = ${actorId} and preset_id = ${presetId}
      order by version desc limit 1`;
    return rows[0] ? parseSnapshot(rows[0]) : undefined;
  }

  async listForOperator(actorId: string): Promise<
    readonly {
      workId: string;
      snapshot: RenderPresetSnapshot;
      createdAt: string;
    }[]
  > {
    const rows = await this.sql<
      (PresetRow & { workId: string; createdAt: Date })[]
    >`
      select p.preset_id as id, p.version, p.fingerprint, p.snapshot,
             p.work_id as "workId", p.created_at as "createdAt"
      from render_presets p
      join works w on w.id = p.work_id
      where w.owner_id = ${actorId}
      order by p.created_at desc, p.work_id, p.preset_id, p.version desc`;
    return rows.map(({ workId, createdAt, ...row }) => ({
      workId,
      createdAt: createdAt.toISOString(),
      snapshot: parseSnapshot(row),
    }));
  }

  async list(
    workId: string,
    actorId: string,
  ): Promise<readonly RenderPresetSnapshot[]> {
    const rows = await this.sql<PresetRow[]>`
      ${presetSelect(this.sql)}
      join works w on w.id = render_presets.work_id
      where render_presets.work_id = ${workId} and w.owner_id = ${actorId}
      order by preset_id, version desc`;
    return rows.map(parseSnapshot);
  }
}
