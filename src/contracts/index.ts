export class ContractError extends Error {
  constructor(
    readonly code:
      | 'UNSUPPORTED_SCHEMA_VERSION'
      | 'INVALID_CONTRACT'
      | 'INVALID_MEDIA_TIME'
      | 'INVALID_TIME_RANGE',
    readonly field: string,
  ) {
    super(`${code}: ${field}`);
  }
}

import {
  EditSpecValidationError,
  validateEditSpecSnapshot,
} from '../modules/clips/composition/edit-spec.js';

type RecordValue = Record<string, unknown>;

function object(value: unknown, field: string): RecordValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new ContractError('INVALID_CONTRACT', field);
  return value as RecordValue;
}

function exact(
  value: RecordValue,
  keys: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(value))
    if (!keys.includes(key))
      throw new ContractError('INVALID_CONTRACT', `${field}.${key}`);
  for (const key of keys)
    if (!(key in value))
      throw new ContractError('INVALID_CONTRACT', `${field}.${key}`);
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new ContractError('INVALID_CONTRACT', field);
  return value;
}

function integer(value: unknown, field: string, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min)
    throw new ContractError('INVALID_MEDIA_TIME', field);
  return value as number;
}

function version(value: RecordValue): void {
  if (value.schemaVersion !== 1)
    throw new ContractError('UNSUPPORTED_SCHEMA_VERSION', 'schemaVersion');
}

function base(
  value: unknown,
  kind: string,
  keys: readonly string[],
): RecordValue {
  const record = object(value, kind);
  version(record);
  exact(record, ['schemaVersion', 'kind', ...keys], kind);
  if (record.kind !== kind)
    throw new ContractError('INVALID_CONTRACT', `${kind}.kind`);
  return record;
}

function span(value: unknown, field: string): void {
  const record = object(value, field);
  exact(record, ['startMs', 'endMs'], field);
  const start = integer(record.startMs, `${field}.startMs`);
  const end = integer(record.endMs, `${field}.endMs`);
  if (start >= end) throw new ContractError('INVALID_TIME_RANGE', field);
}

function ref(value: unknown, field: string): void {
  const record = object(value, field);
  exact(record, ['id', 'revision'], field);
  string(record.id, `${field}.id`);
  integer(record.revision, `${field}.revision`, 1);
}

export function parseArtifact(value: unknown): RecordValue {
  const record = base(value, 'artifact', [
    'id',
    'mediaType',
    'sizeBytes',
    'sha256',
  ]);
  string(record.id, 'artifact.id');
  string(record.mediaType, 'artifact.mediaType');
  integer(record.sizeBytes, 'artifact.sizeBytes');
  if (
    typeof record.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(record.sha256)
  )
    throw new ContractError('INVALID_CONTRACT', 'artifact.sha256');
  return record;
}

export function parseHighlight(value: unknown): RecordValue {
  const record = base(value, 'highlight', [
    'workId',
    'highlight',
    'inputRefs',
    'origin',
    'actorId',
    'createdAt',
    'validationStatus',
  ]);
  string(record.workId, 'highlight.workId');
  const scene = object(record.highlight, 'highlight');
  exact(
    scene,
    [
      'id',
      'revision',
      'sourceArtifactId',
      'timeBase',
      'unit',
      'sourceDurationMs',
      'startMs',
      'punchlineMs',
      'endMs',
    ],
    'highlight',
  );
  string(scene.id, 'highlight.id');
  integer(scene.revision, 'highlight.revision', 1);
  string(scene.sourceArtifactId, 'highlight.sourceArtifactId');
  if (scene.timeBase !== 'source' || scene.unit !== 'ms')
    throw new ContractError('INVALID_CONTRACT', 'highlight.timeBase');
  const duration = integer(
    scene.sourceDurationMs,
    'highlight.sourceDurationMs',
    1,
  );
  const start = integer(scene.startMs, 'highlight.startMs');
  const end = integer(scene.endMs, 'highlight.endMs');
  if (start >= end || end > duration)
    throw new ContractError('INVALID_TIME_RANGE', 'highlight');
  if (scene.punchlineMs !== null) {
    const punchline = integer(scene.punchlineMs, 'highlight.punchlineMs');
    if (punchline <= start || punchline >= end)
      throw new ContractError('INVALID_TIME_RANGE', 'highlight.punchlineMs');
  }
  if (!Array.isArray(record.inputRefs) || record.inputRefs.length < 1)
    throw new ContractError('INVALID_CONTRACT', 'highlight.inputRefs');
  for (const [index, item] of record.inputRefs.entries()) {
    const input = object(item, `highlight.inputRefs.${index}`);
    exact(input, ['kind', 'id', 'checksum'], `highlight.inputRefs.${index}`);
    if (input.kind !== 'artifact')
      throw new ContractError(
        'INVALID_CONTRACT',
        `highlight.inputRefs.${index}.kind`,
      );
    string(input.id, `highlight.inputRefs.${index}.id`);
    const checksum = object(
      input.checksum,
      `highlight.inputRefs.${index}.checksum`,
    );
    exact(
      checksum,
      ['algorithm', 'hex'],
      `highlight.inputRefs.${index}.checksum`,
    );
    if (
      checksum.algorithm !== 'sha256' ||
      typeof checksum.hex !== 'string' ||
      !/^[a-f0-9]{64}$/.test(checksum.hex)
    )
      throw new ContractError(
        'INVALID_CONTRACT',
        `highlight.inputRefs.${index}.checksum`,
      );
  }
  if (
    !record.inputRefs.some(
      (item) => (item as RecordValue).id === scene.sourceArtifactId,
    )
  )
    throw new ContractError('INVALID_CONTRACT', 'highlight.sourceArtifactId');
  if (record.origin !== 'manual')
    throw new ContractError('INVALID_CONTRACT', 'highlight.origin');
  string(record.actorId, 'highlight.actorId');
  if (
    typeof record.createdAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(record.createdAt)
  )
    throw new ContractError('INVALID_CONTRACT', 'highlight.createdAt');
  if (
    record.validationStatus !== 'candidate' &&
    record.validationStatus !== 'accepted'
  )
    throw new ContractError('INVALID_CONTRACT', 'highlight.validationStatus');
  return record;
}

export function parseTranscript(value: unknown): RecordValue {
  const record = base(value, 'transcript', [
    'id',
    'revision',
    'audioArtifactId',
    'timeBase',
    'segments',
  ]);
  string(record.id, 'transcript.id');
  integer(record.revision, 'transcript.revision', 1);
  string(record.audioArtifactId, 'transcript.audioArtifactId');
  if (record.timeBase !== 'source')
    throw new ContractError('INVALID_CONTRACT', 'transcript.timeBase');
  if (!Array.isArray(record.segments))
    throw new ContractError('INVALID_CONTRACT', 'transcript.segments');
  let previousEnd = 0;
  for (const [index, item] of record.segments.entries()) {
    const field = `transcript.segments.${index}`;
    const segment = object(item, field);
    exact(segment, ['startMs', 'endMs', 'text'], field);
    span({ startMs: segment.startMs, endMs: segment.endMs }, field);
    string(segment.text, `${field}.text`);
    if ((segment.startMs as number) < previousEnd)
      throw new ContractError('INVALID_TIME_RANGE', field);
    previousEnd = segment.endMs as number;
  }
  return record;
}

export function parseEditSpec(value: unknown): RecordValue {
  // Imported and manually entered specs use the same immutable snapshot validator.
  // The import is local to keep the contract module independent of repositories.
  let snapshot: Record<string, unknown>;
  try {
    snapshot = validateEditSpecSnapshot(value);
  } catch (error) {
    if (error instanceof EditSpecValidationError)
      throw new ContractError('INVALID_CONTRACT', error.field);
    throw error;
  }
  const record = base(value, 'editSpec', [
    'id',
    'highlightRef',
    'sourceArtifactId',
    'outputDurationMs',
    'profileRef',
    'inputFiles',
    'timeMap',
    'effects',
    ...(Object.hasOwn(snapshot, 'layout') ? ['layout'] : []),
  ]);
  string(record.id, 'editSpec.id');
  ref(record.highlightRef, 'editSpec.highlightRef');
  string(record.sourceArtifactId, 'editSpec.sourceArtifactId');
  integer(record.outputDurationMs, 'editSpec.outputDurationMs', 1);
  string(record.profileRef, 'editSpec.profileRef');
  return snapshot as RecordValue;
}

export function parsePipelineStep(value: unknown): RecordValue {
  const record = base(value, 'pipelineStep', [
    'id',
    'workId',
    'operation',
    'mode',
    'status',
    'inputRefs',
  ]);
  string(record.id, 'pipelineStep.id');
  string(record.workId, 'pipelineStep.workId');
  string(record.operation, 'pipelineStep.operation');
  if (record.mode !== 'manual' && record.mode !== 'automatic')
    throw new ContractError('INVALID_CONTRACT', 'pipelineStep.mode');
  if (
    !['waiting', 'queued', 'running', 'accepted', 'failed'].includes(
      record.status as string,
    )
  )
    throw new ContractError('INVALID_CONTRACT', 'pipelineStep.status');
  if (!Array.isArray(record.inputRefs))
    throw new ContractError('INVALID_CONTRACT', 'pipelineStep.inputRefs');
  for (const [index, item] of record.inputRefs.entries())
    ref(item, `pipelineStep.inputRefs.${index}`);
  return record;
}
