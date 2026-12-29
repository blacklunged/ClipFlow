import type { Sql } from 'postgres';
import { displayVideoGeometry } from '../../modules/sources/media-probe.js';
import type { AcceptedObject } from '../../modules/sources/accepted-object.js';
import type { ObjectMaterializer } from '../../modules/sources/object-materializer.js';
import type {
  HighlightSourceCatalog,
  HighlightSourceInfo,
} from '../../modules/highlights/repository.js';

type SourceRow = {
  id: string;
  sha256: string;
  storageKey: string;
  backend: 'local' | 's3';
  versionId: string | null;
  etag: string | null;
  sizeBytes: string | number;
  metadata: unknown;
};

function metadataRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
      )
        return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

function finiteInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  return value;
}

function videoGeometry(probe: Record<string, unknown>) {
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  for (const value of streams) {
    const stream = metadataRecord(value);
    if (stream.kind !== 'video' || stream.attachedPicture === true) continue;
    const width = finiteInteger(stream.width);
    const height = finiteInteger(stream.height);
    if (width === null || height === null) return null;
    const geometry = displayVideoGeometry({
      index: finiteInteger(stream.index) ?? 0,
      kind: 'video',
      codec: typeof stream.codec === 'string' ? stream.codec : null,
      startTimeMs: finiteInteger(stream.startTimeMs),
      durationMs: finiteInteger(stream.durationMs),
      width,
      height,
      frameRate: null,
      averageFrameRate: null,
      variableFrameRate: false,
      sampleAspectRatio:
        typeof stream.sampleAspectRatio === 'string'
          ? stream.sampleAspectRatio
          : null,
      displayAspectRatio:
        typeof stream.displayAspectRatio === 'string'
          ? stream.displayAspectRatio
          : null,
      rotationDegrees: finiteInteger(stream.rotationDegrees),
      channels: null,
      sampleRate: null,
      attachedPicture: false,
    });
    return geometry
      ? { width: geometry.width, height: geometry.height }
      : { width, height };
  }
  return null;
}

export class SqlHighlightSourceCatalog implements HighlightSourceCatalog {
  constructor(
    private readonly sql: Sql,
    private readonly materializer?: ObjectMaterializer,
  ) {}

  async findVideo(
    workId: string,
    artifactId: string,
    actorId: string,
  ): Promise<HighlightSourceInfo | undefined> {
    const rows = await this.sql<SourceRow[]>`
      select a.id, a.sha256, a.storage_key as "storageKey",
             a.storage_backend as "backend",
             a.storage_version as "versionId", a.storage_etag as "etag",
             a.size_bytes as "sizeBytes", wa.metadata
      from work_artifacts wa
      join artifacts a on a.id = wa.artifact_id
      join works w on w.id = wa.work_id
      where wa.work_id = ${workId} and wa.artifact_id = ${artifactId}
        and w.owner_id = ${actorId} and wa.role in ('video', 'clip')
      order by wa.created_at, wa.id
      limit 1
    `;
    const row = rows[0];
    if (!row) return undefined;
    const metadata = metadataRecord(row.metadata);
    const probe = metadataRecord(metadata.probe);
    const geometry = videoGeometry(probe);
    const artifact: AcceptedObject = {
      id: row.id,
      storageKey: row.storageKey,
      backend: row.backend,
      versionId: row.versionId,
      etag: row.etag,
      sizeBytes: Number(row.sizeBytes),
      sha256: row.sha256,
    };
    const storageKey = this.materializer
      ? await this.materializer.materialize(artifact)
      : row.storageKey;
    return {
      id: row.id,
      sha256: row.sha256,
      storageKey,
      durationMs: finiteInteger(probe.durationMs),
      startTimeMs: finiteInteger(probe.startTimeMs),
      displayWidth: geometry?.width ?? null,
      displayHeight: geometry?.height ?? null,
    };
  }
}
