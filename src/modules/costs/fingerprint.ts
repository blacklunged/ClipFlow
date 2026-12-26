import { createHash } from 'node:crypto';
import { type CostJsonObject, CostValidationError } from './types.js';

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalValue(
  value: unknown,
  field: string,
  stack: WeakSet<object>,
): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new CostValidationError(field);
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') throw new CostValidationError(field);
  if (stack.has(value)) throw new CostValidationError(field);
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) throw new CostValidationError(field);
        items.push(canonicalValue(value[index], field, stack));
      }
      return `[${items.join(',')}]`;
    }
    if (!plainObject(value)) throw new CostValidationError(field);
    const entries: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined) continue;
      entries.push(
        `${JSON.stringify(key)}:${canonicalValue(item, field, stack)}`,
      );
    }
    return `{${entries.join(',')}}`;
  } finally {
    stack.delete(value);
  }
}

export function canonicalJsonObject(value: unknown, field: string): string {
  if (!plainObject(value)) throw new CostValidationError(field);
  return canonicalValue(value, field, new WeakSet());
}

export function normalizeJsonObject(
  value: unknown,
  field: string,
): CostJsonObject {
  const canonical = canonicalJsonObject(value, field);
  const parsed: unknown = JSON.parse(canonical);
  if (!plainObject(parsed)) throw new CostValidationError(field);
  return parsed;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function createCostRequestFingerprint(input: {
  operationId: string;
  kind: string;
  workId: string | null;
  pipelineAttemptId: string | null;
  actorId: string;
  currency: string;
  amountMicros: bigint;
  budgetId?: string | null;
  evidence: CostJsonObject;
  metadata: CostJsonObject;
}): string {
  const canonical = canonicalValue(
    {
      version: 1,
      operationId: input.operationId,
      kind: input.kind,
      workId: input.workId,
      pipelineAttemptId: input.pipelineAttemptId,
      actorId: input.actorId,
      currency: input.currency,
      amountMicros: input.amountMicros.toString(),
      ...(input.budgetId ? { budgetId: input.budgetId } : {}),
      evidence: canonicalJsonObject(input.evidence, 'evidence'),
      metadata: canonicalJsonObject(input.metadata, 'metadata'),
    },
    'request',
    new WeakSet(),
  );
  return sha256(canonical);
}

export function createCostReleaseFingerprint(input: {
  operationId: string;
  actorId: string;
  reason: string;
  evidence: CostJsonObject;
  metadata: CostJsonObject;
}): string {
  const canonical = canonicalValue(
    {
      version: 1,
      operationId: input.operationId,
      actorId: input.actorId,
      reason: input.reason,
      evidence: canonicalJsonObject(input.evidence, 'evidence'),
      metadata: canonicalJsonObject(input.metadata, 'metadata'),
    },
    'release',
    new WeakSet(),
  );
  return sha256(canonical);
}
