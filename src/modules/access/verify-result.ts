import { type ManualResult, validateResult } from '../pipeline/work.js';
import type { ArtifactRegistry } from '../sources/accepted-object.js';

export async function verifyManualResult(
  result: ManualResult,
  artifacts: ArtifactRegistry,
): Promise<void> {
  validateResult(result);
  const refs = result.inputRefs;
  if (!Array.isArray(refs)) throw new Error('INVALID_INPUT_REFS');
  const requiredId =
    result.kind === 'highlight'
      ? (result.payload.highlight as Record<string, unknown>).sourceArtifactId
      : result.kind === 'transcript'
        ? result.payload.audioArtifactId
        : result.kind === 'editSpec'
          ? result.payload.sourceArtifactId
          : undefined;
  if (
    requiredId &&
    !refs.some((item) => (item as { id?: unknown }).id === requiredId)
  )
    throw new Error('INVALID_INPUT_REFS');
  if (result.kind === 'editSpec') {
    const files = result.payload.inputFiles as unknown[];
    if (
      !files.every((file) =>
        refs.some(
          (ref) =>
            (ref as { id?: unknown }).id ===
            (file as Record<string, unknown>).id,
        ),
      )
    )
      throw new Error('INVALID_INPUT_REFS');
  }
  for (const value of refs) {
    const ref = value as {
      kind?: unknown;
      id?: unknown;
      checksum?: { algorithm?: unknown; hex?: unknown };
    };
    if (
      ref?.kind !== 'artifact' ||
      typeof ref.id !== 'string' ||
      ref.checksum?.algorithm !== 'sha256' ||
      typeof ref.checksum.hex !== 'string'
    )
      throw new Error('INVALID_INPUT_REFS');
    const stored = await artifacts.get(ref.id);
    if (!stored || stored.sha256 !== ref.checksum.hex)
      throw new Error('ARTIFACT_MISMATCH');
  }
  if (result.kind === 'artifact') {
    const stored = await artifacts.get(result.id);
    if (
      !stored ||
      stored.sha256 !== result.payload.sha256 ||
      stored.sizeBytes !== result.payload.sizeBytes
    )
      throw new Error('ARTIFACT_MISMATCH');
  }
}
