import type { ArtifactRegistry } from '../sources/accepted-object.js';
import type { ManualResult, WorkView } from './work.js';
import { validateResult, type WorkRepository } from './work.js';

export class ExchangeError extends Error {
  constructor(
    readonly code:
      | 'INVALID_MANIFEST'
      | 'LOCAL_PATH'
      | 'ARTIFACT_MISMATCH'
      | 'WORK_EXISTS',
  ) {
    super(code);
  }
}

type ArtifactRef = { id: string; sha256: string; sizeBytes: number };
type ExportedResult = ManualResult & {
  origin: 'manual';
  artifactRefs: ArtifactRef[];
};
export type WorkManifest = {
  schemaVersion: 1;
  work: { id: string; title: string; revision: number; ownerId: string };
  results: ExportedResult[];
};

function rejectLocalPaths(value: unknown): void {
  if (typeof value === 'string') {
    if (/^(?:file:\/\/|\.{1,2}[\\/]|[\\/]|[a-zA-Z]:[\\/])/.test(value))
      throw new ExchangeError('LOCAL_PATH');
  } else if (Array.isArray(value)) {
    for (const item of value) rejectLocalPaths(item);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (['path', 'storageKey', 'tempPath'].includes(key))
        throw new ExchangeError('LOCAL_PATH');
      rejectLocalPaths(item);
    }
  }
}

function declaredRefs(result: ManualResult): ArtifactRef[] {
  if (!Array.isArray(result.inputRefs))
    throw new ExchangeError('INVALID_MANIFEST');
  const refs: ArtifactRef[] = [];
  for (const input of result.inputRefs) {
    if (!input || typeof input !== 'object')
      throw new ExchangeError('INVALID_MANIFEST');
    const ref = input as Record<string, unknown>;
    if (ref.kind !== 'artifact' || typeof ref.id !== 'string')
      throw new ExchangeError('INVALID_MANIFEST');
    const checksum = ref.checksum as Record<string, unknown> | undefined;
    if (checksum?.algorithm !== 'sha256' || typeof checksum.hex !== 'string')
      throw new ExchangeError('INVALID_MANIFEST');
    refs.push({ id: ref.id, sha256: checksum.hex, sizeBytes: -1 });
  }
  if (result.kind === 'highlight') {
    const payloadRefs = result.payload.inputRefs;
    if (JSON.stringify(payloadRefs) !== JSON.stringify(result.inputRefs))
      throw new ExchangeError('INVALID_MANIFEST');
  }
  const requiredId =
    result.kind === 'transcript'
      ? result.payload.audioArtifactId
      : result.kind === 'editSpec'
        ? result.payload.sourceArtifactId
        : result.kind === 'highlight'
          ? (result.payload.highlight as Record<string, unknown>)
              .sourceArtifactId
          : undefined;
  if (requiredId !== undefined && !refs.some((ref) => ref.id === requiredId))
    throw new ExchangeError('INVALID_MANIFEST');
  if (result.kind === 'editSpec') {
    const files = result.payload.inputFiles;
    if (
      !Array.isArray(files) ||
      files.some(
        (file) =>
          !refs.some((ref) => ref.id === (file as Record<string, unknown>).id),
      )
    )
      throw new ExchangeError('INVALID_MANIFEST');
  }
  if (result.kind === 'artifact') {
    const payload = result.payload;
    if (
      typeof payload.sha256 !== 'string' ||
      typeof payload.sizeBytes !== 'number'
    )
      throw new ExchangeError('INVALID_MANIFEST');
    refs.push({
      id: result.id,
      sha256: payload.sha256,
      sizeBytes: payload.sizeBytes,
    });
  }
  return refs;
}

async function verifyRefs(
  result: ManualResult,
  registry: ArtifactRegistry,
  expected?: ArtifactRef[],
): Promise<ArtifactRef[]> {
  const declared = declaredRefs(result);
  const verified: ArtifactRef[] = [];
  for (const ref of declared) {
    const stored = await registry.get(ref.id);
    if (
      !stored ||
      stored.sha256 !== ref.sha256 ||
      (ref.sizeBytes >= 0 && stored.sizeBytes !== ref.sizeBytes)
    )
      throw new ExchangeError('ARTIFACT_MISMATCH');
    verified.push({
      id: stored.id,
      sha256: stored.sha256,
      sizeBytes: stored.sizeBytes,
    });
  }
  if (expected && JSON.stringify(expected) !== JSON.stringify(verified))
    throw new ExchangeError('ARTIFACT_MISMATCH');
  return verified;
}

export class WorkExchange {
  constructor(
    private readonly works: WorkRepository,
    private readonly artifacts: ArtifactRegistry,
  ) {}

  async export(workId: string, actorId: string): Promise<WorkManifest> {
    const work = await this.works.get(workId, actorId);
    if (!work) throw new ExchangeError('INVALID_MANIFEST');
    rejectLocalPaths(work);
    const results: ExportedResult[] = [];
    for (const result of work.results) {
      validateResult(result);
      rejectLocalPaths(result.payload);
      rejectLocalPaths(result.inputRefs);
      results.push({
        ...result,
        origin: 'manual',
        artifactRefs: await verifyRefs(result, this.artifacts),
      });
    }
    return {
      schemaVersion: 1,
      work: {
        id: work.id,
        title: work.title,
        revision: work.revision,
        ownerId: work.ownerId,
      },
      results,
    };
  }

  async import(manifest: WorkManifest, actorId: string): Promise<WorkView> {
    if (
      manifest.schemaVersion !== 1 ||
      !manifest.work ||
      !Array.isArray(manifest.results) ||
      manifest.work.ownerId !== actorId ||
      manifest.work.revision !== manifest.results.length + 1
    )
      throw new ExchangeError('INVALID_MANIFEST');
    rejectLocalPaths(manifest);
    if (await this.works.get(manifest.work.id, actorId))
      throw new ExchangeError('WORK_EXISTS');
    for (const result of manifest.results) {
      if (result.origin !== 'manual' || result.actorId !== actorId)
        throw new ExchangeError('INVALID_MANIFEST');
      if (
        result.kind === 'highlight' &&
        result.payload.workId !== manifest.work.id
      )
        throw new ExchangeError('INVALID_MANIFEST');
      validateResult(result);
      await verifyRefs(result, this.artifacts, result.artifactRefs);
    }
    const values = manifest.results.map((result) => {
      const { origin: _origin, artifactRefs: _artifactRefs, ...value } = result;
      return value;
    });
    return this.works.createWithResults(
      manifest.work.id,
      manifest.work.title,
      actorId,
      values,
    );
  }
}
