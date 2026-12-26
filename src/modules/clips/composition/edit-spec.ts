import { CompositionLayoutError, validateCompositionLayout } from './layout.js';

export const SUPPORTED_EFFECTS = new Set([
  'blurBackground',
  'crop',
  'captions',
]);

export class EditSpecValidationError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_EDIT_SPEC: ${field}`);
  }
}

export type EditSpecSnapshot = Readonly<Record<string, unknown>>;

function fail(field: string): never {
  throw new EditSpecValidationError(field);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return fail(field);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) return fail(field);
  return value;
}

function ms(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return fail(field);
  return value as number;
}

function cloneAndFreeze(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(cloneAndFreeze));
  if (value && typeof value === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value))
      copy[key] = cloneAndFreeze(item);
    return Object.freeze(copy);
  }
  return value;
}

export function validateEditSpecSnapshot(value: unknown): EditSpecSnapshot {
  const spec = record(value, 'editSpec');
  let layout: ReturnType<typeof validateCompositionLayout> | undefined;
  if (Object.hasOwn(spec, 'layout')) {
    try {
      layout = validateCompositionLayout(spec.layout);
    } catch (error) {
      if (error instanceof CompositionLayoutError) {
        const field =
          error.field === 'layout'
            ? 'editSpec.layout'
            : error.field.startsWith('layout.')
              ? `editSpec.${error.field}`
              : `editSpec.layout.${error.field}`;
        return fail(field);
      }
      throw error;
    }
  }
  const files = spec.inputFiles;
  if (!Array.isArray(files) || files.length === 0)
    return fail('editSpec.inputFiles');
  const ids = new Set<string>();
  for (const [index, item] of files.entries()) {
    const field = `editSpec.inputFiles.${index}`;
    const file = record(item, field);
    if (
      Object.keys(file).some(
        (key) => !['id', 'sha256', 'sizeBytes'].includes(key),
      )
    )
      return fail(
        `${field}.${Object.keys(file).find((key) => !['id', 'sha256', 'sizeBytes'].includes(key))}`,
      );
    const id = text(file.id, `${field}.id`);
    if (ids.has(id)) return fail(`${field}.id`);
    ids.add(id);
    if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256))
      return fail(`${field}.sha256`);
    if (!Number.isSafeInteger(file.sizeBytes) || (file.sizeBytes as number) < 0)
      return fail(`${field}.sizeBytes`);
  }
  if (
    typeof spec.sourceArtifactId !== 'string' ||
    !ids.has(spec.sourceArtifactId)
  )
    return fail('editSpec.sourceArtifactId');
  const duration = ms(spec.outputDurationMs, 'editSpec.outputDurationMs');
  if (duration <= 0) return fail('editSpec.outputDurationMs');
  const map = spec.timeMap;
  if (!Array.isArray(map) || map.length === 0) return fail('editSpec.timeMap');
  let output = 0;
  for (const [index, item] of map.entries()) {
    const field = `editSpec.timeMap.${index}`;
    const segment = record(item, field);
    const inputId = text(segment.inputFileId, `${field}.inputFileId`);
    if (!ids.has(inputId)) return fail(`${field}.inputFileId`);
    const sourceStart = ms(segment.sourceStartMs, `${field}.sourceStartMs`);
    const sourceEnd = ms(segment.sourceEndMs, `${field}.sourceEndMs`);
    const outputStart = ms(segment.outputStartMs, `${field}.outputStartMs`);
    const outputEnd = ms(segment.outputEndMs, `${field}.outputEndMs`);
    if (sourceEnd <= sourceStart) return fail(field);
    if (outputStart !== output || outputEnd <= outputStart) return fail(field);
    if (outputEnd > duration) return fail(`${field}.outputEndMs`);
    if (outputEnd - outputStart !== sourceEnd - sourceStart) return fail(field);
    output = outputEnd;
  }
  if (output !== duration) return fail('editSpec.timeMap');
  if (!Array.isArray(spec.effects)) return fail('editSpec.effects');
  for (const [index, effect] of spec.effects.entries()) {
    const kind = text(
      record(effect, `editSpec.effects.${index}`).kind,
      `editSpec.effects.${index}.kind`,
    );
    if (!SUPPORTED_EFFECTS.has(kind))
      return fail(`editSpec.effects.${index}.kind`);
  }
  const snapshot = { ...spec };
  if (layout) snapshot.layout = layout;
  return cloneAndFreeze(snapshot) as EditSpecSnapshot;
}
